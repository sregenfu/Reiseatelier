const test = require("node:test");
const assert = require("node:assert/strict");
const TripFile = require("./trip-file.js");
const planner = require("./planner.js");

function fixture() {
  const [start, first, second] = planner.swedenRoundTrip("kiel", "east");
  const stay = { id: "N/123", name: "Platz am See", lat: 57.72, lon: 12.94, nights: 3, website: "https://example.org/" };
  const firstKey = planner.sightKey(first);
  const secondKey = planner.sightKey(second);
  const points = [start, first, { ...stay, stayFor: firstKey }, start];
  const geometry = { type: "LineString", coordinates: points.map(point => [point.lon, point.lat]) };
  const leg = { distance: 10000, duration: 600, steps: [{ mode: "driving", distance: 10000, duration: 600, geometry }] };
  return {
    start, destination: start, country: { name: "Schweden", countryCode: "se" },
    transport: "camper", departure: "2027-08-01", days: 20, roundTrip: true,
    tourName: "Ostschweden", tourInterests: ["nature", "water"], planned: [first, second], selected: [first],
    route: { points, geometry, distance: 30000, duration: 1800, legs: [leg, leg, leg] },
    limit: 150, unroutable: 0, alternativePool: [second],
    overnights: new Map([[firstKey, stay], [secondKey, { ...stay, id: "N/456" }]]),
    activeOvernights: new Map([[firstKey, stay]]), skippedSights: new Set([secondKey]),
    sightLimits: new Map([[firstKey, 235]]), dayGaps: new Map([[firstKey, 2], [planner.sightKey(start), 1]]),
    stayTypes: new Map([[firstKey, "camping"]]), stayWebsiteFilters: new Map([[`${firstKey}|camping`, false]])
  };
}

const form = { start: "Frankfurt", destination: "Schweden", arrival: "", ferry: "kiel", tour: "east", interests: ["water"], periodStrategy: "redistribute" };

test("HTML-Reisedaten erhalten Route, Abwahl, Unterkunft und individuelle Einstellungen", () => {
  const original = fixture();
  const data = TripFile.snapshot(original, form);
  const html = `<!doctype html>${TripFile.marker}${TripFile.embeddedData(data)}${TripFile.endMarker}`;
  const restored = TripFile.parseHtml(html);
  assert.deepEqual(restored.trip.route, original.route);
  for (const field of ["overnights", "activeOvernights", "skippedSights", "sightLimits", "dayGaps", "stayTypes", "stayWebsiteFilters"]) {
    assert.deepEqual(restored.trip[field], original[field]);
  }
  assert.deepEqual(restored.form, form);
  const oldForm = { ...form };
  delete oldForm.periodStrategy;
  assert.doesNotThrow(() => TripFile.restore(TripFile.snapshot(original, oldForm)));
});

test("HTML-Inhalt bleibt Daten und beschädigte oder gefährliche Dateien werden abgewiesen", () => {
  const original = fixture();
  original.planned[0].name = "</script><script>alert(1)</script>";
  const text = TripFile.embeddedData(TripFile.snapshot(original, form));
  assert.ok(!text.includes("</script>"));
  assert.throws(() => TripFile.parseHtml("<html>fremd</html>"), /Reiseatelier-Daten/);
  assert.throws(() => TripFile.parseHtml(`${TripFile.marker}{}{${TripFile.endMarker}`), /JSON/);
  const data = TripFile.snapshot(fixture(), form);
  data.trip.planned[0] = { ...data.trip.planned[0], url: "javascript:alert(1)" };
  assert.throws(() => TripFile.restore(data), /ungültig/);
  const mismatch = TripFile.snapshot(fixture(), form);
  mismatch.trip.route = { ...mismatch.trip.route, legs: [] };
  assert.throws(() => TripFile.restore(mismatch), /ungültig/);
  assert.throws(() => TripFile.restore({ ...mismatch, version: 2 }), /ungültig/);
});

test("Zugreise mit Bahnhof und Straßenroute oder Schätzung lässt sich importieren", () => {
  const start = { name: "Frankfurt", lat: 50.1, lon: 8.7 };
  const destination = { name: "Göteborg Hauptbahnhof", lat: 57.7, lon: 12 };
  const sight = { id: "node/2", name: "Museum", lat: 57.72, lon: 12.02, url: "https://www.openstreetmap.org/node/2" };
  const source = fixture();
  Object.assign(source, {
    start, destination, country: { name: "Schweden", countryCode: "se" }, transport: "train", localTransport: "train",
    roundTrip: false, destinationIsCountry: true, planned: [sight], selected: [sight],
    route: planner.estimateRoute(start, destination, [sight], "train"),
    overnights: new Map(), activeOvernights: new Map(), skippedSights: new Set(), sightLimits: new Map(),
    dayGaps: new Map(), stayTypes: new Map(), stayWebsiteFilters: new Map(), alternativePool: []
  });
  const restored = TripFile.restore(TripFile.snapshot(source, { ...form, arrival: "Göteborg Hauptbahnhof" }));
  assert.equal(restored.trip.destination.name, "Göteborg Hauptbahnhof");
  assert.equal(restored.trip.localTransport, "train");
  assert.deepEqual(restored.trip.route, source.route);
  const geometry = { type: "LineString", coordinates: [[destination.lon, destination.lat], [sight.lon, sight.lat]] };
  const road = { distance: 5000, duration: 600, geometry, legs: [{
    distance: 5000, duration: 600, steps: [{ mode: "driving", distance: 5000, duration: 600, geometry },
      { mode: "driving", distance: 0, duration: 0, geometry: { type: "LineString", coordinates: [[sight.lon, sight.lat]] } }]
  }] };
  source.localTransport = "car";
  source.route = planner.combineArrivalWithRoad(source.route, road);
  const withRoad = TripFile.restore(TripFile.snapshot(source, { ...form, arrival: "Göteborg Hauptbahnhof" }));
  assert.deepEqual(withRoad.trip.route.groundGeometry, geometry);
  assert.equal(withRoad.trip.localTransport, "car");
});

test("Zug- und Flugrundreisen mit Rückkehr zum Zielbahnhof/-flughafen lassen sich importieren", () => {
  const start = { name: "Frankfurt", lat: 50.1, lon: 8.7 };
  const destination = { name: "Göteborg Flughafen", lat: 57.7, lon: 12 };
  const sight = { id: "node/2", name: "Museum", lat: 57.72, lon: 12.02, url: "https://www.openstreetmap.org/node/2" };
  const source = fixture();
  Object.assign(source, {
    start, destination, country: { name: "Schweden", countryCode: "se" }, transport: "plane",
    localTransport: "train", localRoundTrip: true, roundTrip: false, destinationIsCountry: false,
    planned: [sight], selected: [sight],
    route: planner.estimateRoute(start, destination, [sight], "plane", true),
    overnights: new Map(), activeOvernights: new Map(), skippedSights: new Set(), sightLimits: new Map(),
    dayGaps: new Map(), stayTypes: new Map(), stayWebsiteFilters: new Map(), alternativePool: []
  });
  const restored = TripFile.restore(TripFile.snapshot(source, { ...form, arrival: "Göteborg Flughafen" }));
  assert.equal(restored.trip.localRoundTrip, true);
  assert.equal(restored.trip.route.points[restored.trip.route.points.length - 1].name, destination.name);
  const road = {
    points: [destination, sight, destination],
    distance: 50000, duration: 3600,
    legs: [{ distance: 25000, duration: 1800 }, { distance: 25000, duration: 1800 }],
    geometry: { type: "LineString", coordinates: [[destination.lon, destination.lat], [sight.lon, sight.lat], [destination.lon, destination.lat]] }
  };
  source.localTransport = "car";
  source.route = planner.combineArrivalWithRoad(planner.estimateRoute(start, destination, [], "plane"), road);
  const restoredCarTrip = TripFile.restore(TripFile.snapshot(source, { ...form, arrival: "Göteborg Flughafen" }));
  assert.equal(restoredCarTrip.trip.route.points.length, 4);
  assert.equal(restoredCarTrip.trip.localTransport, "car");
  const manySights = Array.from({ length: 9 }, (_, index) => ({
    id: `node/${index + 10}`, name: `Ziel ${index + 1}`, lat: 57.72 + index / 1000, lon: 12.02 + index / 1000,
    url: `https://www.openstreetmap.org/node/${index + 10}`
  }));
  source.localTransport = "train";
  source.planned = manySights;
  source.selected = manySights;
  source.route = planner.estimateRoute(start, destination, manySights, "plane", true);
  const restoredMultiStop = TripFile.restore(TripFile.snapshot(source, { ...form, arrival: "Göteborg Flughafen" }));
  assert.equal(restoredMultiStop.trip.selected.length, 9);
});
