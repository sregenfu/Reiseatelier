const test = require("node:test");
const assert = require("node:assert/strict");
const { distanceKm, roadStayResults, overpassStays, stayMetadata, staysNearWater, roadToNextResults, planPoints, filterSightPlan, breakMinutes, estimateRoute, combineArrivalWithRoad, countrySightsQuery, countrySights, swedenRoundTrip, orderRoundTripStops, themedRoundTripStops, addRouteCandidates, withOvernights, groupLegs, distributeSightDays, scheduleLegs, redistributeStageDays, moveStageDay, outsidePlanLegs, roadLegCoordinates, replaceRoadLeg, ferrySegments, matchingFerryWays, sampleRoute, classifyPlace, addDays, safeWebsite } = require("./planner.js");

const frankfurt = { name: "Frankfurt", lat: 50.1109, lon: 8.6821 };
const goteborg = { name: "Göteborg", lat: 57.7089, lon: 11.9746 };
const stop = { name: "Ausflug", lat: 57.8, lon: 12.1 };

test("Alternative Unterkunftssuche verarbeitet nahe Knoten und Flächen und erkennt unvollständige Antworten", () => {
  const node = { type: "node", id: 1, lat: 57.71, lon: 11.98, tags: { name: "Camping" } };
  const way = { type: "way", id: 2, center: { lat: 57.72, lon: 11.98 }, tags: {} };
  const data = { elements: [node, node, way, { ...node, id: 3, lat: 60 }, { ...node, id: 4, lat: null }, { ...node, id: 5, tags: { name: "   " } }] };
  const result = overpassStays(data, goteborg, 50);
  assert.deepEqual(result.places.map(place => [place.id, place.name]), [
    ["N/1", "Camping"]
  ]);
  assert.equal(result.limited, false);
  assert.throws(() => overpassStays({ elements: [], remark: "runtime error: timeout" }, goteborg, 50), /vollständige Antwort/);
  const many = { elements: Array.from({ length: 76 }, (_, i) => ({ ...node, id: i + 1 })) };
  assert.equal(overpassStays(many, goteborg, 50).places.length, 75);
  assert.equal(overpassStays(many, goteborg, 50).limited, true);
});

test("Unterkunftsangaben und Wassersuche verwenden nur geprüfte Daten", () => {
  assert.deepEqual(stayMetadata({ website: "https://example.org", image: "javascript:alert(1)", waterfront: "yes" }), {
    website: "https://example.org/", image: null, waterfront: true
  });
  assert.deepEqual(stayMetadata({}), { website: null, image: null, waterfront: false });
  const places = [{ id: "a", roadDistance: 100 }, { id: "b", roadDistance: 200 }];
  const result = staysNearWater(places, { elements: [
    { type: "count", tags: { total: "0" } }, { type: "count", tags: { total: "3" } }
  ] });
  assert.deepEqual(result.map(place => [place.id, place.waterNearby]), [["b", true], ["a", false]]);
  assert.throws(() => staysNearWater(places, { elements: [], remark: "timeout" }), /vollständige Antwort/);
  assert.throws(() => staysNearWater([places[0]], { elements: [{ type: "count", tags: {} }] }), /ungültige Ergebnisse/);
});

test("Luftlinie und Pausenvorschläge berücksichtigen Grenzwerte", () => {
  assert.ok(distanceKm(frankfurt, goteborg) > 850 && distanceKm(frankfurt, goteborg) < 900);
  assert.equal(breakMinutes(7200), 0);
  assert.equal(breakMinutes(7201), 15);
  assert.equal(breakMinutes(14401), 30);
});

test("Unterkünfte verwenden die tatsächliche Straßenentfernung und Fahrzeit bis höchstens 100 km", () => {
  const places = [{ name: "Grenze" }, { name: "Zu weit" }, { name: "Ohne Route" }, { name: "Nahe" }];
  const result = roadStayResults(places, {
    code: "Ok", distances: [[100000, 100001, null, 4200]], durations: [[7200, 7201, null, 600]]
  });
  assert.deepEqual(result.places.map(place => [place.name, place.roadDistance, place.roadDuration]), [
    ["Grenze", 100000, 7200], ["Nahe", 4200, 600]
  ]);
  assert.equal(result.unroutable, 1);
  assert.deepEqual(roadStayResults(places, {
    code: "Ok", distances: [[100000, 100001, null, 4200]], durations: [[7200, 7201, null, 600]]
  }, 50).places.map(place => place.name), ["Nahe"]);
  assert.equal(roadStayResults(places, {
    code: "Ok", distances: [[100000, 100001, null, 4200]], durations: [[7200, 7201, null, 600]]
  }, 150).places.length, 3);
  assert.throws(() => roadStayResults(places, { code: "Ok", distances: [[0]], durations: [[0]] }), /Ungültige Antwort/);
  assert.throws(() => roadStayResults([{ name: "Fehler" }], {
    code: "Ok", distances: [[null]], durations: [[10]]
  }), /Ungültige Straßenentfernung/);
});

test("Entfernungsfilter erhält lange Fahrten nach einer Unterkunft und begrenzt andere Ziele", () => {
  const start = { name: "Start" };
  const a = { id: "a" }, b = { id: "b" }, c = { id: "c" };
  const overnight = { name: "Hotel" };
  const stays = new Map([["b", overnight]]);
  const { points, indexes } = planPoints(start, [a, b, c], stays);
  assert.deepEqual(points, [start, a, b, overnight, c]);
  const matrix = [
    [0, 60000, 40000, 45000, 90000],
    [60000, 0, 30000, 40000, 100000],
    [40000, 30000, 0, 10000, 20000],
    [45000, 40000, 10000, 0, 55000],
    [90000, 100000, 20000, 55000, 0]
  ];
  assert.deepEqual(filterSightPlan([a, b, c], indexes, { code: "Ok", distances: matrix }, 50), {
    selected: [b, c], activeStayKeys: ["b"], unroutable: 0
  });
  assert.deepEqual(filterSightPlan([a, b, c], indexes, { code: "Ok", distances: matrix }, 50, new Map([["b", 100]])), {
    selected: [b, c], activeStayKeys: ["b"], unroutable: 0
  });
  assert.deepEqual(filterSightPlan([a, b, c], indexes, { code: "Ok", distances: matrix }, 50, new Map([["b", 5]])), {
    selected: [b], activeStayKeys: [], unroutable: 0
  });
  matrix[2][3] = 51000;
  assert.deepEqual(filterSightPlan([a, b, c], indexes, { code: "Ok", distances: matrix }, 50), {
    selected: [b, c], activeStayKeys: [], unroutable: 0
  });
  matrix[0][2] = null;
  assert.equal(filterSightPlan([a, b, c], indexes, { code: "Ok", distances: matrix }, 50).unroutable, 1);
  assert.throws(() => filterSightPlan([a, b, c], indexes, { code: "Ok", distances: [] }, 50), /Ungültige Antwort/);
});

test("Nach einer Unterkunft bleibt ein Ziel über 150 km und die folgende Etappe erhalten", () => {
  const sights = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const { indexes } = planPoints({ name: "Start" }, sights, new Map([["a", { name: "Hotel" }]]));
  const matrix = [
    [0, 10000, 20000, 200000, 210000],
    [10000, 0, 10000, 160000, 170000],
    [20000, 10000, 0, 151000, 160000],
    [200000, 160000, 151000, 0, 20000],
    [210000, 170000, 160000, 20000, 0]
  ];
  assert.deepEqual(filterSightPlan(sights, indexes, { code: "Ok", distances: matrix }, 150), {
    selected: sights, activeStayKeys: ["a"], unroutable: 0
  });
  matrix[2][3] = null;
  assert.deepEqual(filterSightPlan(sights, indexes, { code: "Ok", distances: matrix }, 150), {
    selected: [sights[0], sights[2]], activeStayKeys: ["a"], unroutable: 1
  });
});

test("Mehrere Nächte verschieben Folgeetappen und Routentage nur für aktive Unterkünfte", () => {
  const first = { id: "a" }, second = { id: "b" };
  const hotel = { name: "Hotel", nights: 3 };
  const campsite = { name: "Camping", nights: 2 };
  const stays = new Map([["a", hotel], ["b", campsite]]);
  const points = [frankfurt, ...withOvernights([first, second], stays), frankfurt];
  const groups = groupLegs({ points, legs: Array.from({ length: points.length - 1 }, () => ({ distance: 10000, duration: 600 })) });
  const schedule = scheduleLegs(groups, stays, 2);
  assert.deepEqual(schedule.stages.map(stage => [stage.day, stage.nights]), [[2, 3], [5, 2], [7, 0]]);
  assert.equal(schedule.totalDays, 7);
  assert.equal(scheduleLegs(groups.slice(0, 1), stays, 2).totalDays, 5);
  assert.equal(scheduleLegs([], stays, 2).totalDays, 1);
  stays.set("a", { name: "Hotel" });
  assert.deepEqual(scheduleLegs(groups, stays, 2).stages.map(stage => stage.day), [2, 3, 5]);
  const withoutStay = groupLegs({ points: [frankfurt, second], legs: [{ distance: 10000, duration: 600 }] });
  assert.equal(scheduleLegs(withoutStay, stays, 1).totalDays, 1);
  assert.equal(scheduleLegs(groups.slice(0, 1), stays, 2).totalDays, 3);
  stays.set("a", { nights: 0 });
  assert.throws(() => scheduleLegs(groups, stays, 2), /Ungültige Anzahl/);
  stays.delete("a");
  assert.throws(() => scheduleLegs(groups, stays, 2), /Unterkunft der Etappe fehlt/);
});

test("Mehr als 20 erreichbare Ziele werden ergänzt, ohne die Reihenfolge der Ausgangsziele zu ändern", () => {
  const start = { id: "start", x: 0 }, end = { id: "end", x: 0 };
  const planned = Array.from({ length: 10 }, (_, index) => ({ id: `p${index}`, x: index + 1 }));
  const candidates = Array.from({ length: 15 }, (_, index) => ({ id: `c${index}`, x: index / 2 + 1 }));
  const all = [start, ...planned, end, ...candidates];
  const distances = all.map(a => all.map(b => Math.abs(a.x - b.x) * 1000));
  const result = addRouteCandidates(start, planned, end, candidates, { code: "Ok", distances }, 50, 21);
  assert.equal(result.length, 21);
  assert.equal(result.filter(place => place.autoAdded).length, 11);
  assert.deepEqual(result.filter(place => !place.autoAdded), planned);
  for (let i = 0; i < all.length; i++) {
    for (let j = planned.length + 2; j < all.length; j++) distances[i][j] = null;
  }
  assert.deepEqual(addRouteCandidates(start, planned, end, candidates, { code: "Ok", distances }, 50, 21), planned);
  assert.throws(() => addRouteCandidates(start, planned, end, candidates, { code: "Ok", distances: [] }, 50, 21), /Ungültige Antwort/);
});

test("Tageszuordnung erlaubt gleiche Tage und Lücken und verlängert bestehende Übernachtungen", () => {
  const sights = Array.from({ length: 21 }, (_, index) => ({ id: `s${index}` }));
  const groups = sights.map(sight => ({ sight, stay: null }));
  groups.push({ sight: { name: "Terminal" }, stay: null });
  const empty = new Map();
  const gaps = distributeSightDays(sights, 20);
  const schedule = scheduleLegs(groups, empty, 2, gaps);
  assert.equal(schedule.totalDays, 20);
  assert.equal(schedule.stages.filter(stage => stage.day === 2).length, 2);
  assert.equal(schedule.stages[20].day, 19);
  const adjusted = moveStageDay(schedule.stages, empty, gaps, 2, 5, 2);
  const later = scheduleLegs(groups, adjusted.overnights, 2, adjusted.dayGaps);
  assert.equal(later.stages[2].day, 5);
  assert.equal(later.totalDays, schedule.totalDays + 2);
  const stay = { id: "hotel", nights: 1 };
  const stayedGroups = [{ sight: sights[0], stay: { stayFor: "s0" } }, { sight: sights[1], stay: null }];
  const stays = new Map([["s0", stay]]);
  const initial = scheduleLegs(stayedGroups, stays, 2);
  const changed = moveStageDay(initial.stages, stays, empty, 1, 5, 2);
  assert.equal(changed.overnights.get("s0").nights, 3);
  assert.equal(scheduleLegs(stayedGroups, changed.overnights, 2, changed.dayGaps).stages[1].day, 5);
  assert.throws(() => moveStageDay(initial.stages, stays, empty, 1, 2, 2), /frühestens am nächsten Tag/);
  assert.equal(stays.get("s0").nights, 1);
});

test("Neue Verteilung behält Aufenthalte und übersprungene Ziele und nutzt den gewählten Zeitraum", () => {
  const groups = [
    { sight: { id: "a" }, stay: { stayFor: "a" } },
    { sight: { id: "b" }, stay: null },
    { sight: { id: "c" }, stay: { stayFor: "c" } },
    { sight: { id: "terminal" }, stay: null }
  ];
  const stays = new Map([["a", { nights: 3 }], ["c", { nights: 2 }]]);
  const originalGaps = new Map([["b", 7], ["skipped", 4]]);
  const result = redistributeStageDays(groups, stays, originalGaps, 10, 2);
  const schedule = scheduleLegs(groups, stays, 2, result.dayGaps);
  assert.equal(result.fits, true);
  assert.equal(result.minimumDays, 7);
  assert.deepEqual(schedule.stages.map(stage => [stage.day, stage.nights]), [[2, 3], [6, 0], [7, 2], [10, 0]]);
  assert.equal(schedule.totalDays, 10);
  assert.equal(result.dayGaps.get("skipped"), 4);
  assert.equal(originalGaps.get("b"), 7);
  assert.equal(stays.get("a").nights, 3);
  const tooShort = redistributeStageDays(groups, stays, originalGaps, 6, 2);
  assert.equal(tooShort.fits, false);
  assert.equal(tooShort.minimumDays, 7);
  assert.deepEqual(tooShort.dayGaps, originalGaps);
  const compact = redistributeStageDays(groups.map(group => ({ ...group, stay: null })), new Map(), new Map(), 3, 2);
  assert.deepEqual(scheduleLegs(groups.map(group => ({ ...group, stay: null })), new Map(), 2, compact.dayGaps).stages.map(stage => stage.day), [2, 2, 2, 3]);
});

test("Abweichende Teilstrecken der tatsächlichen Route werden erneut gefiltert, nicht die Rückfahrt", () => {
  const first = { id: "sight/1" };
  const second = { id: "sight/2" };
  const stay = { stayFor: "sight/1" };
  const route = {
    points: [frankfurt, first, stay, second, frankfurt],
    legs: [{ distance: 50001 }, { distance: 50000 }, { distance: 50001 }, { distance: 200000 }]
  };
  assert.deepEqual(outsidePlanLegs(route, [first, second], 50), { sights: ["sight/1"], stays: [] });
  assert.deepEqual(outsidePlanLegs(route, [first, second], 50, 1), { sights: [], stays: [] });
  route.legs[1].distance = 50001;
  assert.deepEqual(outsidePlanLegs(route, [first, second], 50, 1), { sights: [], stays: ["sight/1"] });
  assert.deepEqual(outsidePlanLegs(route, [first, second], 50, 1, new Map([["sight/1", 100]])), { sights: [], stays: [] });
});

test("Fahrtstrecken von Unterkünften zur nächsten Sehenswürdigkeit bleiben gerichtet und melden fehlende Wege", () => {
  const places = [{ id: "a" }, { id: "b" }];
  const result = roadToNextResults(places, {
    code: "Ok", distances: [[12000], [null]], durations: [[800], [null]]
  });
  assert.deepEqual(result.map(place => [place.id, place.nextDistance, place.nextDuration]), [
    ["a", 12000, 800], ["b", null, null]
  ]);
  assert.throws(() => roadToNextResults(places, { code: "Ok", distances: [[1]], durations: [[2]] }), /Ungültige Antwort/);
  assert.throws(() => roadToNextResults([{ id: "a" }], {
    code: "Ok", distances: [[null]], durations: [[2]]
  }), /Ungültige Straßenstrecke/);
});

test("Zug und Flug planen Sehenswürdigkeiten nach dem Bahnhof oder Flughafen ein", () => {
  const direct = estimateRoute(frankfurt, goteborg, [], "train");
  const via = estimateRoute(frankfurt, goteborg, [stop], "train");
  assert.deepEqual(via.points.map(point => point.name), ["Frankfurt", "Göteborg", "Ausflug"]);
  assert.ok(via.distance > direct.distance);
  const flight = estimateRoute(frankfurt, goteborg, [stop], "plane");
  assert.deepEqual(flight.points.map(point => point.name), ["Frankfurt", "Göteborg", "Ausflug"]);
  assert.equal(flight.legs[0].flight, true);
  assert.equal(flight.legs[1].flight, false);
  assert.ok(flight.legs[1].duration > 0);
  assert.equal(flight.duration, flight.legs[0].duration + flight.legs[1].duration);
  assert.ok(Math.abs(flight.legs[1].distance / 1000 - distanceKm(goteborg, stop) * 1.3) < 0.001);
  assert.ok(Math.abs(flight.legs[1].duration - flight.legs[1].distance / 1000 / 80 * 3600) < 0.001);
});

test("Lokale Zug-Rundreise endet wieder am Zielbahnhof", () => {
  const route = estimateRoute(frankfurt, goteborg, [stop], "plane", true);
  assert.deepEqual(route.points.map(point => point.name), ["Frankfurt", "Göteborg", "Ausflug", "Göteborg"]);
  assert.equal(route.legs.length, 3);
  assert.equal(route.legs[0].flight, true);
  assert.equal(route.legs[2].flight, false);
});

test("Straßenroute ergänzt Flug- oder Zuganreise ohne doppelte Zielstrecke", () => {
  const road = { distance: 30000, duration: 1800, legs: [{ distance: 30000, duration: 1800 }], geometry: { type: "LineString", coordinates: [[11.9746, 57.7089], [12.1, 57.8]] } };
  for (const transport of ["plane", "train"]) {
    const arrival = estimateRoute(frankfurt, goteborg, [stop], transport);
    const combined = combineArrivalWithRoad(arrival, road);
    assert.equal(combined.distance, arrival.legs[0].distance + 30000);
    assert.equal(combined.duration, arrival.legs[0].duration + 1800);
    assert.equal(combined.roadDuration, 1800);
    assert.equal(combined.legs.length, 2);
    assert.deepEqual(combined.points.map(point => point.name), ["Frankfurt", "Göteborg", "Ausflug"]);
    assert.deepEqual(combined.groundGeometry, road.geometry);
  }
});

test("Mietwagen-Rundreise kombiniert Anreise, lokale Etappen und Rückkehr zum Flughafen", () => {
  const arrival = estimateRoute(frankfurt, goteborg, [], "plane");
  const local = {
    points: [goteborg, stop, goteborg],
    distance: 50000, duration: 3600,
    legs: [
      { distance: 25000, duration: 1800 },
      { distance: 25000, duration: 1800 }
    ],
    geometry: { type: "LineString", coordinates: [[goteborg.lon, goteborg.lat], [stop.lon, stop.lat], [goteborg.lon, goteborg.lat]] }
  };
  const combined = combineArrivalWithRoad(arrival, local);
  assert.deepEqual(combined.points.map(point => point.name), ["Frankfurt", "Göteborg", "Ausflug", "Göteborg"]);
  assert.equal(combined.legs.length, 3);
  assert.equal(combined.distance, arrival.distance + local.distance);
  assert.equal(combined.roadDuration, local.duration);
});

test("Sehenswürdigkeiten werden auf die Landesrelation begrenzt und ohne Ergebnislimit gesucht", () => {
  const query = countrySightsQuery(52822);
  assert.match(query, /area\(3600052822\)->\.country/);
  assert.match(query, /out center;/);
  assert.throws(() => countrySightsQuery(0), /Ländergrenze/);
});

test("OSM-Knoten und Flächen liefern auswählbare Orte und Kategorien", () => {
  const places = countrySights([
    { type: "node", id: 1, lat: 58, lon: 12, tags: { name: "Fall", natural: "waterfall" } },
    { type: "way", id: 2, center: { lat: 59, lon: 18 }, tags: { name: "Slott", "name:de": "Schloss", historic: "castle" } },
    { type: "way", id: 3, tags: { name: "Ohne Koordinaten" } },
    { type: "node", id: 4, lat: 58, lon: 12, tags: { name: "   " } },
    { type: "node", id: 5, lat: 58, lon: 12, tags: { name: "Wasserfall", waterway: "waterfall" } }
  ]);
  assert.deepEqual(places.map(place => place.id), ["node/1", "way/2", "node/5"]);
  assert.ok(places[0].interests.includes("waterfall"));
  assert.ok(places[2].interests.includes("waterfall"));
  assert.equal(places[1].name, "Schloss");
  assert.ok(places[1].interests.includes("city"));
  assert.equal(places[1].url, "https://www.openstreetmap.org/way/2");
  assert.throws(() => countrySights(null), /Ungültige Antwort/);
});

test("Göteborg-Rundreise hat 13 Etappen und verwendet das Terminal der gewählten Fähre", () => {
  const kiel = swedenRoundTrip("kiel");
  const denmark = swedenRoundTrip("frederikshavn");
  assert.equal(kiel.length - 1, 13);
  assert.deepEqual(kiel[0], kiel[kiel.length - 1]);
  assert.deepEqual(denmark[0], denmark[denmark.length - 1]);
  assert.notDeepEqual(kiel[0], denmark[0]);
  assert.deepEqual(kiel.slice(1, -1), denmark.slice(1, -1));
  assert.throws(() => swedenRoundTrip("unknown"), /Fährverbindung/);
  const west = swedenRoundTrip("kiel", "west");
  assert.equal(west.length - 1, 13);
  assert.deepEqual(west[0], kiel[0]);
  assert.ok(west.some(point => point.name.includes("Smögen")));
  assert.ok(!kiel.some(point => point.name.includes("Smögen")));
  const east = swedenRoundTrip("kiel", "east");
  assert.ok(east.some(point => point.interests?.includes("capital")));
  assert.ok(east.some(point => point.interests?.includes("museum")));
  assert.ok(east.some(point => point.interests?.includes("island")));
  assert.deepEqual(east[0], east[east.length - 1]);
  assert.throws(() => swedenRoundTrip("kiel", "unknown"), /Rundreisevorschlag/);
});

test("Rundreiseziele werden ab einem frei gewählten Flughafen nach erreichbarer Straßenentfernung sortiert", () => {
  const stops = [{ name: "Nähe" }, { name: "Zu weit" }, { name: "Nächste Etappe" }];
  const data = { code: "Ok", distances: [
    [0, 20000, 300000, 90000],
    [20000, 0, 280000, 30000],
    [300000, 280000, 0, 250000],
    [90000, 30000, 250000, 0]
  ] };
  const result = orderRoundTripStops(stops, data, 100);
  assert.deepEqual(result.stops.map(stop => stop.name), ["Nähe", "Nächste Etappe"]);
  assert.deepEqual(result.indexes, [1, 3]);
  assert.throws(() => orderRoundTripStops(stops, { code: "Error", distances: [] }, 100), /Straßenentfernungen/);
});

test("Themenroute ergänzt erreichbare Zwischenstopps und erhält nicht erreichbare Ziele zum Filtern", () => {
  const stops = [
    { name: "Zwischenziel", interests: ["city"] },
    { name: "Museum", interests: ["museum"] },
    { name: "Natur", interests: ["nature"] }
  ];
  const data = { code: "Ok", distances: [
    [0, 40000, 90000, 200000],
    [40000, 0, 40000, 100000],
    [90000, 40000, 0, 90000],
    [200000, 100000, 90000, 0]
  ] };
  const result = themedRoundTripStops(stops, ["museum", "nature"], data, 50);
  assert.deepEqual(result.map(point => [point.name, point.themeStopover]), [
    ["Zwischenziel", true], ["Museum", false], ["Natur", false]
  ]);
  const natureOnly = themedRoundTripStops(stops, ["nature"], data, 100);
  assert.deepEqual(natureOnly.map(point => [point.name, point.themeStopover]), [
    ["Zwischenziel", true], ["Natur", false]
  ]);
  assert.equal(result.find(point => point.name === "Museum").themeStopover, false);
  assert.throws(() => themedRoundTripStops(stops, ["island"], data, 50), /keine Ziele/);
  assert.throws(() => themedRoundTripStops(stops, ["museum"], { code: "Ok", distances: [[0]] }, 50), /Ungültige Antwort/);
});

test("Alternative Straßenetappe ersetzt Geometrie, Kilometer und Zeit ohne andere Etappen zu ändern", () => {
  const leg = (coordinates, distance, duration) => ({ distance, duration, steps: [{ mode: "driving", geometry: { coordinates } }] });
  const first = leg([[12, 57], [12.1, 57]], 10000, 600);
  const second = leg([[12.1, 57], [12.2, 57]], 10000, 700);
  const route = { points: [frankfurt, goteborg, stop], legs: [first, second], distance: 20000, duration: 1300 };
  const replacement = leg([[12, 57], [12.05, 57.01], [12.1, 57]], 12000, 800);
  const alternative = { distance: 12000, duration: 800, legs: [replacement] };
  const updated = replaceRoadLeg(route, 0, alternative);
  assert.equal(updated.distance, 22000);
  assert.equal(updated.duration, 1500);
  assert.equal(updated.legs[1], second);
  assert.deepEqual(updated.geometry.coordinates, [[12, 57], [12.05, 57.01], [12.1, 57], [12.1, 57], [12.2, 57]]);
  assert.notDeepEqual(roadLegCoordinates(first), roadLegCoordinates(replacement));
  assert.equal(route.legs[0], first);
  assert.throws(() => replaceRoadLeg(route, 0, { ...alternative, legs: [leg([[12.5, 57], [12.6, 57]], 1, 1)] }), /Straßenanschlüsse/);
});

test("Übernachtungen liegen hinter dem jeweiligen Ziel und starten die nächste Etappe", () => {
  const first = { id: "node/1", name: "Sehenswürdigkeit 1" };
  const second = { id: "way/2", name: "Sehenswürdigkeit 2" };
  const hotel = { id: "N/10", name: "Hotel" };
  const stays = new Map([[first.id, hotel]]);
  const points = [frankfurt, ...withOvernights([first, second], stays), goteborg];
  assert.deepEqual(points.map(point => point.name), ["Frankfurt", "Sehenswürdigkeit 1", "Hotel", "Sehenswürdigkeit 2", "Göteborg"]);
  assert.equal(points[2].stayFor, first.id);
  assert.equal(hotel.stayFor, undefined);
  const legs = [1000, 2000, 3000, 4000].map(distance => ({ distance, duration: distance / 10 }));
  const groups = groupLegs({ points, legs });
  assert.equal(groups.length, 3);
  assert.equal(groups[0].distance, 3000);
  assert.equal(groups[0].duration, 300);
  assert.equal(groups[1].start.name, "Hotel");
  assert.equal(groups[1].sight.name, "Sehenswürdigkeit 2");
  assert.equal(groups[2].sight.name, "Göteborg");
  assert.deepEqual(withOvernights([first, second], new Map()), [first, second]);
});

test("Fährabschnitte werden mit Koordinaten und Etappe aus den Routingdaten erfasst", () => {
  const segment = (name, points, distance) => ({
    mode: "ferry", name, geometry: { coordinates: points }, distance, duration: 300
  });
  const route = { legs: [
    { steps: [{ mode: "driving" }, segment("Fähre", [[14.4, 58], [14.41, 58]], 1000), segment("", [[14.41, 58], [14.42, 58]], 1000)] },
    { steps: [{ mode: "driving" }, segment("Andere Fähre", [[12, 57], [12.1, 57]], 1500)] },
    {}
  ] };
  const ferries = ferrySegments(route);
  assert.equal(ferries.length, 2);
  assert.equal(ferries[0].name, "Fähre");
  assert.equal(ferries[0].distance, 2000);
  assert.equal(ferries[0].duration, 600);
  assert.equal(ferries[1].legIndex, 1);
  assert.deepEqual(ferries[1].coordinates[1], [12.1, 57]);
  assert.deepEqual(ferrySegments({ legs: [{}] }), []);
  const consecutive = ferrySegments({ legs: [{ steps: [
    segment("", [[14.4, 58], [14.41, 58]], 100),
    segment("Erste Fähre", [[14.41, 58], [14.42, 58]], 100),
    segment("Zweite Fähre", [[14.42, 58], [14.43, 58]], 100)
  ] }] });
  assert.deepEqual(consecutive.map(ferry => [ferry.name, ferry.distance]), [
    ["Erste Fähre", 200], ["Zweite Fähre", 100]
  ]);
});

test("Fähranbieter werden nur mit geometrisch passenden Fahrzeugfähren verknüpft", () => {
  const points = [[14.4, 58], [14.41, 58], [14.42, 58]];
  const elements = [
    { type: "node", id: 1, lat: 58, lon: 14.4 },
    { type: "node", id: 2, lat: 58, lon: 14.41 },
    { type: "node", id: 3, lat: 58, lon: 14.42 },
    { type: "node", id: 4, lat: 58.2, lon: 14.42 },
    { type: "way", id: 10, nodes: [1, 2, 3], tags: { route: "ferry", operator: "A" } },
    { type: "way", id: 11, nodes: [1, 2, 3], tags: { route: "ferry", motor_vehicle: "no" } },
    { type: "way", id: 12, nodes: [1, 4], tags: { route: "ferry" } },
    { type: "way", id: 13, nodes: [1, 2, 999], tags: { route: "ferry" } }
  ];
  assert.deepEqual(matchingFerryWays(elements, points).map(way => way.id), [10]);
});

test("Reisezeitraum zählt den Abreisetag mit und berücksichtigt Jahreswechsel", () => {
  assert.equal(addDays("2026-08-01", 1), "2026-08-01");
  assert.equal(addDays("2026-12-30", 4), "2027-01-02");
});

test("Interessen und Routenstichproben werden sinnvoll zugeordnet", () => {
  assert.ok(classifyPlace("Wasserfall", []).includes("waterfall"));
  assert.ok(classifyPlace("Schloss", ["Kategorie:Bauwerk in Schweden"]).includes("city"));
  assert.deepEqual(sampleRoute([[1, 1], [2, 2], [3, 3], [4, 4], [5, 5]], 3), [[1, 1], [3, 3], [5, 5]]);
});

test("nur HTTP-Webadressen werden zugelassen", () => {
  assert.equal(safeWebsite("javascript:alert(1)"), null);
  assert.equal(safeWebsite("https://example.org"), "https://example.org/");
});
