"use strict";

const $ = id => document.getElementById(id);
const form = $("trip-form");
const statusMessage = $("status");
const results = $("results");
const submit = $("submit");
const swedenSubmit = $("sweden-trip");
const labels = { car: "Auto", camper: "Wohnmobil", train: "Zug", plane: "Flugzeug" };
const themeLabels = { nature: "Natur", water: "Wasser und Küste", city: "Städte und Kultur", museum: "Museen", capital: "Hauptstadt", island: "Inseln und Schären" };
const routeControls = "#sights input, #planned-sights input, .filter, #sight-search, #legs select, #legs input, #stay-type, #distance-limit, #custom-distance-limit, #alternative-leg, #departure, #days, #period-strategy";
let map;
let sightMarkers;
let mapRoutes;
let stayMarkers;
let trip = null;
let generation = 0;
let stayRequest = 0;
let destinationStays = null;
let destinationStaysShown = 9;
let lastLocationRequest = 0;
const stayDetailsCache = new Map();
let activeLookups = 0;
const lookupQueue = [];

function customDistance(input) {
  const value = input.valueAsNumber;
  input.setCustomValidity(Number.isSafeInteger(value) && value >= 1 && Number.isSafeInteger(value * 1000)
    ? "" : "Bitte eine gültige positive ganze Kilometerzahl eingeben.");
  return input.reportValidity() ? value : null;
}

function distanceLimit() {
  return $("distance-limit").value === "variable"
    ? customDistance($("custom-distance-limit")) : Number($("distance-limit").value);
}

function setRouteControlsDisabled(disabled) {
  document.querySelectorAll(routeControls).forEach(control => {
    control.disabled = disabled || control.dataset.selected === "true" ||
      (control.id === "custom-distance-limit" && $("distance-limit").value !== "variable");
  });
}

const today = new Date();
const augustYear = today.getMonth() >= 7 ? today.getFullYear() + 1 : today.getFullYear();
$("departure").value = `${augustYear}-08-01`;

async function getJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: options.signal || AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function limitedLookup(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      activeLookups++;
      Promise.resolve().then(task).then(resolve, reject).finally(() => {
        activeLookups--;
        if (lookupQueue.length) lookupQueue.shift()();
      });
    };
    if (activeLookups < 3) run();
    else lookupQueue.push(run);
  });
}

async function findLocation(query, countryCode = "", kind = "") {
  const wait = Math.max(0, 1100 - (Date.now() - lastLocationRequest));
  if (wait) await new Promise(resolve => setTimeout(resolve, wait));
  lastLocationRequest = Date.now();
  const params = new URLSearchParams({ q: query, format: "jsonv2", addressdetails: "1", limit: kind ? "10" : "1", "accept-language": "de" });
  if (countryCode) params.set("countrycodes", countryCode);
  if (kind === "country") params.set("featuretype", "country");
  const locations = await getJson(`https://nominatim.openstreetmap.org/search?${params}`);
  if (!Array.isArray(locations)) throw new Error("Ungültige Antwort der Ortssuche.");
  const isArrivalKind = kind === "train" || kind === "plane";
  const location = locations.find(item => {
    if (countryCode && item.address?.country_code !== countryCode) return false;
    if (kind === "country") return item.addresstype === "country" && item.osm_type === "relation";
    if (kind === "train") return item.category === "railway" && ["station", "halt"].includes(item.type);
    if (kind === "plane") return item.category === "aeroway" && ["aerodrome", "airport"].includes(item.type);
    return true;
  }) || (isArrivalKind ? locations.find(item =>
    !countryCode || item.address?.country_code === countryCode) : null);
  if (!location) throw new Error(`„${query}“ wurde${kind === "train" ? " nicht als Bahnhof oder Ort" : kind === "plane" ? " nicht als Flughafen oder Ort" : ""} im angegebenen Suchgebiet gefunden. Bitte die Angabe präzisieren.`);
  const point = {
    name: location.display_name, lat: Number(location.lat), lon: Number(location.lon),
    type: location.addresstype || location.type, country: location.address?.country,
    countryCode: location.address?.country_code, osmType: location.osm_type, osmId: Number(location.osm_id)
  };
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) throw new Error(`Ungültige Koordinaten für „${query}“.`);
  return point;
}

async function findRoadRoute(points) {
  const coordinates = points.map(point => `${point.lon},${point.lat}`).join(";");
  const data = await getJson(`https://router.project-osrm.org/route/v1/driving/${coordinates}?overview=full&geometries=geojson&steps=true`);
  if (data.code !== "Ok" || !data.routes?.length) throw new Error("Für diese Punkte wurde keine Straßenroute gefunden.");
  return { ...data.routes[0], points };
}

async function filterPlannedSights(current, planned, limit, overnights) {
  if (!planned.length) return { selected: [], activeOvernights: new Map(), unroutable: 0 };
  const start = current.roundTrip ? current.start : current.destination;
  const { points, indexes } = TravelPlanner.planPoints(start, planned, overnights);
  const coordinates = points.map(point => `${point.lon},${point.lat}`).join(";");
  const data = await getJson(`https://router.project-osrm.org/table/v1/driving/${coordinates}?annotations=distance`);
  const result = TravelPlanner.filterSightPlan(planned, indexes, data, limit, current.sightLimits);
  return { ...result, activeOvernights: new Map(result.activeStayKeys.map(key => [key, overnights.get(key)])) };
}

function discoveryStart(current) {
  const last = current.selected[current.selected.length - 1];
  return last ? current.activeOvernights.get(TravelPlanner.sightKey(last)) || last : current.roundTrip ? current.start : current.destination;
}

function sightLimit(current, sight) {
  return current.sightLimits.get(TravelPlanner.sightKey(sight)) ?? current.limit;
}

function nextSight(current, sight) {
  const index = current.selected.findIndex(item => TravelPlanner.sightKey(item) === TravelPlanner.sightKey(sight));
  return index < 0 ? null : current.selected[index + 1] || null;
}

async function roadCandidates(point, places, limit) {
  const batches = [];
  for (let i = 0; i < places.length; i += 75) batches.push(places.slice(i, i + 75));
  const results = await Promise.all(batches.map(batch => limitedLookup(async () => {
    const coordinates = [point, ...batch].map(place => `${place.lon},${place.lat}`).join(";");
    const destinations = batch.map((_, index) => index + 1).join(";");
    const data = await getJson(`https://router.project-osrm.org/table/v1/driving/${coordinates}?sources=0&destinations=${destinations}&annotations=distance,duration`);
    return TravelPlanner.roadStayResults(batch, data, limit);
  })));
  return {
    places: results.flatMap(result => result.places).sort((a, b) => a.roadDistance - b.roadDistance),
    unroutable: results.reduce((total, result) => total + result.unroutable, 0)
  };
}

async function calculateRoute(current, selected) {
  const stops = TravelPlanner.withOvernights(selected, current.activeOvernights);
  if (current.roundTrip) return findRoadRoute([current.start, ...stops, current.destination]);
  if (current.transport === "train" || current.transport === "plane") {
    if (current.localTransport === "car" && stops.length) {
      const estimate = TravelPlanner.estimateRoute(current.start, current.destination, [], current.transport);
      const road = await findRoadRoute([current.destination, ...stops, current.destination]);
      return TravelPlanner.combineArrivalWithRoad(estimate, road);
    }
    return TravelPlanner.estimateRoute(current.start, current.destination, stops, current.transport,
      current.localTransport === "train");
  }
  return findRoadRoute(current.destinationIsCountry && stops.length
    ? [current.start, ...stops] : [current.start, current.destination, ...stops]);
}

async function applyPlan(current, planned, limit, requiredSight = null) {
  const previous = current.activeOvernights;
  const excludedSights = new Set();
  const excludedStays = new Set();
  try {
    for (let attempt = 0; attempt <= planned.length + current.overnights.size; attempt++) {
      const sights = planned.filter(sight => !current.skippedSights.has(TravelPlanner.sightKey(sight)) &&
        !excludedSights.has(TravelPlanner.sightKey(sight)));
      const stays = new Map([...current.overnights].filter(([key]) => !excludedStays.has(key)));
      const filtered = await filterPlannedSights(current, sights, limit, stays);
      current.activeOvernights = filtered.activeOvernights;
      const route = await calculateRoute(current, filtered.selected);
      const road = current.transport === "car" || current.transport === "camper" || current.localTransport === "car";
      const skipArrival = current.transport === "train" || current.transport === "plane" ||
        (!current.roundTrip && current.destinationIsCountry);
      const outside = road ? TravelPlanner.outsidePlanLegs(route, filtered.selected, limit, skipArrival ? 1 : 0, current.sightLimits)
        : { sights: [], stays: [] };
      if (outside.sights.length || outside.stays.length) {
        outside.sights.forEach(key => excludedSights.add(key));
        outside.stays.forEach(key => excludedStays.add(key));
        continue;
      }
      if (requiredSight && !filtered.selected.some(sight => TravelPlanner.sightKey(sight) === requiredSight)) {
        throw new Error("Die Alternative ist von der vorherigen Etappe nicht erreichbar oder liegt über der geltenden Entfernungsgrenze.");
      }
      current.planned = planned;
      current.selected = filtered.selected;
      current.route = route;
      current.limit = limit;
      current.unroutable = filtered.unroutable;
      current.roadAlternatives = null;
      current.alternativeMessage = "";
      current.altToken = (current.altToken || 0) + 1;
      current.altSearching = false;
      current.mapStays = null;
      return;
    }
    throw new Error("Die Route konnte nicht innerhalb der Entfernungsgrenze berechnet werden.");
  } catch (error) {
    current.activeOvernights = previous;
    throw error;
  }
}

function createLink(text, href) {
  const link = document.createElement("a");
  link.textContent = text;
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function transitSearchUrl(start, destination) {
  const query = new URLSearchParams({
    api: "1",
    origin: start.name,
    destination: destination.name,
    travelmode: "transit"
  });
  return `https://www.google.com/maps/dir/?${query}`;
}

function formattedDistance(meters) {
  return `${Math.round(meters / 1000).toLocaleString("de-DE")} km`;
}

function formattedDuration(seconds) {
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)} Std. ${String(minutes % 60).padStart(2, "0")} Min.`;
}

function formatDate(value) {
  const [year, month, day] = value.split("-");
  return `${day}.${month}.${year}`;
}

function coordinatesText(place) {
  const latitude = `${Math.abs(place.lat).toFixed(5)}° ${place.lat < 0 ? "S" : "N"}`;
  const longitude = `${Math.abs(place.lon).toFixed(5)}° ${place.lon < 0 ? "W" : "O"}`;
  return `${latitude}, ${longitude}`;
}

async function fetchSightImage(wikipedia) {
  const match = /^([a-z][a-z0-9-]{0,19}):([^|]+)$/i.exec(wikipedia || "");
  if (!match) return null;
  const [, language, title] = match;
  const endpoint = `https://${language.toLowerCase()}.wikipedia.org/w/api.php`;
  const params = new URLSearchParams({
    action: "query", titles: title, prop: "pageimages", piprop: "thumbnail|name",
    pithumbsize: "200", redirects: "1", format: "json", origin: "*"
  });
  const result = await limitedLookup(() => getJson(`${endpoint}?${params}`));
  if (result.error) throw new Error(result.error.info || "Wikipedia-Fehler");
  const page = Object.values(result.query?.pages || {})[0];
  if (!page?.thumbnail?.source || !page.pageimage) return null;
  const imageParams = new URLSearchParams({
    action: "query", titles: `File:${page.pageimage}`, prop: "imageinfo", iiprop: "url|extmetadata",
    format: "json", origin: "*"
  });
  const imageData = await limitedLookup(() => getJson(`${endpoint}?${imageParams}`));
  if (imageData.error) throw new Error(imageData.error.info || "Wikipedia-Fehler");
  const imagePage = Object.values(imageData.query?.pages || {})[0];
  const info = imagePage?.imageinfo?.[0];
  const artistHtml = info?.extmetadata?.Artist?.value;
  const license = info?.extmetadata?.LicenseShortName?.value;
  const source = TravelPlanner.safeWebsite(page.thumbnail.source);
  const credit = TravelPlanner.safeWebsite(info?.descriptionurl);
  if (!artistHtml || !license || !source || !credit) throw new Error("Bildnachweis unvollständig.");
  const artist = new DOMParser().parseFromString(artistHtml, "text/html").body.textContent.trim();
  if (!artist) throw new Error("Urheberangabe fehlt.");
  return { source, credit, artist, license, title: page.title };
}

function createSightImage(current, place, observers = current.imageObservers) {
  const figure = document.createElement("figure");
  figure.className = "stage-picture";
  const caption = document.createElement("figcaption");
  caption.textContent = place.wikipedia || place.id ? "Bild wird geladen …" : "Kein Bild verfügbar";
  figure.append(caption);
  if (!place.wikipedia && !place.id) return figure;
  const load = async () => {
    try {
      let wikipedia = place.wikipedia;
      if (!wikipedia && /^(node|way|relation)\/\d+$/.test(place.id || "")) {
        if (!current.wikipediaCache.has(place.id)) {
          const request = limitedLookup(async () => {
            const data = await getJson(`https://api.openstreetmap.org/api/0.6/${place.id}.json`);
            if (!Array.isArray(data.elements) || !data.elements.length) throw new Error("OpenStreetMap-Objekt fehlt.");
            return data.elements[0].tags?.wikipedia || null;
          }).catch(error => {
            current.wikipediaCache.delete(place.id);
            throw error;
          });
          current.wikipediaCache.set(place.id, request);
        }
        wikipedia = await current.wikipediaCache.get(place.id);
      }
      if (!wikipedia) {
        if (figure.isConnected) caption.textContent = "Kein Bild verfügbar";
        return;
      }
      if (!current.imageCache.has(wikipedia)) {
        const request = fetchSightImage(wikipedia).catch(error => {
          current.imageCache.delete(wikipedia);
          throw error;
        });
        current.imageCache.set(wikipedia, request);
      }
      const image = await current.imageCache.get(wikipedia);
      if (!figure.isConnected) return;
      if (!image) {
        caption.textContent = "Kein Bild verfügbar";
        return;
      }
      const photo = document.createElement("img");
      photo.src = image.source;
      photo.alt = `Bild zu ${image.title}`;
      photo.loading = "lazy";
      photo.addEventListener("error", () => {
        photo.remove();
        caption.textContent = "Bild konnte nicht geladen werden.";
      });
      const credit = createLink(`${image.artist} · ${image.license}`, image.credit);
      credit.addEventListener("click", event => event.stopPropagation());
      caption.replaceChildren(document.createTextNode(`Bild: ${image.title} · `), credit);
      figure.prepend(photo);
    } catch (error) {
      console.error("Bildsuche fehlgeschlagen:", error);
      if (figure.isConnected) caption.textContent = "Bild konnte nicht geladen werden.";
    }
  };
  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        load();
      }
    }, { rootMargin: "200px" });
    observers.push(observer);
    observer.observe(figure);
  } else load();
  return figure;
}

function coordinateLink(point) {
  const link = createLink(coordinatesText(point), `https://www.openstreetmap.org/?mlat=${point.lat}&mlon=${point.lon}#map=14/${point.lat}/${point.lon}`);
  return link;
}

async function findOperatorWebsites(operator, countryCode) {
  const params = new URLSearchParams({
    action: "wbsearchentities", search: operator, language: countryCode === "se" ? "sv" : "en",
    type: "item", limit: "10", format: "json", origin: "*"
  });
  const found = await limitedLookup(() => getJson(`https://www.wikidata.org/w/api.php?${params}`));
  if (found.error) throw new Error(found.error.info || "Wikidata-Fehler");
  if (!Array.isArray(found.search)) throw new Error("Ungültige Wikidata-Antwort.");
  const matches = found.search.filter(item =>
    item.label?.normalize("NFKC").toLocaleLowerCase() === operator.normalize("NFKC").toLocaleLowerCase() &&
    /^Q[1-9][0-9]*$/.test(item.id)
  );
  if (matches.length !== 1) return [];
  const claimsParams = new URLSearchParams({
    action: "wbgetentities", ids: matches[0].id, props: "claims", format: "json", origin: "*"
  });
  const claims = await limitedLookup(() => getJson(`https://www.wikidata.org/w/api.php?${claimsParams}`));
  if (claims.error) throw new Error(claims.error.info || "Wikidata-Fehler");
  return [...new Set((claims.entities?.[matches[0].id]?.claims?.P856 || [])
    .map(item => TravelPlanner.safeWebsite(item.mainsnak?.datavalue?.value)).filter(Boolean))];
}

async function ferryOperatorConflict(ways, operator) {
  const ids = [...new Set(ways.map(way => way.tags?.wikidata).filter(id => /^Q[1-9][0-9]*$/.test(id || "")))];
  if (ids.length !== 1 || !operator) return null;
  const params = new URLSearchParams({ action: "wbgetentities", ids: ids[0], props: "claims", format: "json", origin: "*" });
  const entity = await limitedLookup(() => getJson(`https://www.wikidata.org/w/api.php?${params}`));
  if (entity.error) throw new Error(entity.error.info || "Wikidata-Fehler");
  const operatorIds = [...new Set((entity.entities?.[ids[0]]?.claims?.P137 || [])
    .map(claim => claim.mainsnak?.datavalue?.value?.id).filter(id => /^Q[1-9][0-9]*$/.test(id || "")))];
  if (!operatorIds.length || operatorIds.length > 10) return null;
  const labelParams = new URLSearchParams({
    action: "wbgetentities", ids: operatorIds.join("|"), props: "labels|aliases|claims",
    languages: "sv|de|en", format: "json", origin: "*"
  });
  const labels = await limitedLookup(() => getJson(`https://www.wikidata.org/w/api.php?${labelParams}`));
  if (labels.error) throw new Error(labels.error.info || "Wikidata-Fehler");
  const normalized = value => value.normalize("NFKC").toLocaleLowerCase().trim();
  const names = operatorIds.flatMap(id => {
    const item = labels.entities?.[id] || {};
    return [...Object.values(item.labels || {}).map(label => label.value),
      ...Object.values(item.aliases || {}).flatMap(aliases => aliases.map(alias => alias.value))].filter(Boolean);
  });
  if (!names.length || names.some(name => normalized(name) === normalized(operator))) return null;
  const displayNames = operatorIds.map(id => {
    const item = labels.entities?.[id]?.labels || {};
    return item.sv?.value || item.de?.value || item.en?.value;
  }).filter(Boolean);
  const websites = operatorIds.flatMap(id => (labels.entities?.[id]?.claims?.P856 || [])
    .map(claim => TravelPlanner.safeWebsite(claim.mainsnak?.datavalue?.value)).filter(Boolean));
  return { message: `Wikidata nennt abweichend: ${displayNames.join(", ")}.`, websites };
}

async function findRouteWebsites(ways, operatorSites) {
  const articles = [...new Set(ways.map(way => way.tags?.wikipedia).filter(Boolean))];
  if (articles.length !== 1 || !operatorSites.length) return [];
  const match = /^([a-z][a-z0-9-]{0,19}):([^|]+)$/i.exec(articles[0]);
  if (!match) return [];
  const [, language, title] = match;
  const params = new URLSearchParams({
    action: "query", titles: title, prop: "extlinks", ellimit: "max", redirects: "1", format: "json", origin: "*"
  });
  const data = await limitedLookup(() => getJson(`https://${language.toLowerCase()}.wikipedia.org/w/api.php?${params}`));
  if (data.error) throw new Error(data.error.info || "Wikipedia-Fehler");
  const page = Object.values(data.query?.pages || {})[0];
  const domains = operatorSites.map(site => new URL(site).hostname.replace(/^www\./, "").toLowerCase());
  return [...new Set((page?.extlinks || []).map(link => TravelPlanner.safeWebsite(link["*"])).filter(url => {
    if (!url) return false;
    const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
    return domains.some(domain => host === domain || host.endsWith(`.${domain}`));
  }))];
}

async function findFerryDetails(segment, countryCode) {
  if (segment.coordinates.length < 2) throw new Error("Fährkoordinaten fehlen in der Routing-Antwort.");
  const [lon, lat] = segment.coordinates[Math.floor(segment.coordinates.length / 2)];
  const delta = 0.003;
  if (lat - delta < -90 || lat + delta > 90 || lon - delta < -180 || lon + delta > 180) {
    throw new Error("Die Fährstrecke liegt außerhalb des unterstützten Suchbereichs.");
  }
  const params = new URLSearchParams({ bbox: [lon - delta, lat - delta, lon + delta, lat + delta].join(",") });
  const data = await limitedLookup(() => getJson(`https://api.openstreetmap.org/api/0.6/map.json?${params}`));
  if (!Array.isArray(data.elements)) throw new Error("Ungültige OpenStreetMap-Antwort.");
  const ways = TravelPlanner.matchingFerryWays(data.elements, segment.coordinates);
  const operators = [...new Set(ways.map(way => way.tags?.operator).filter(Boolean))];
  let websites = [...new Set(ways.flatMap(way => [
    TravelPlanner.safeWebsite(way.tags?.website), TravelPlanner.safeWebsite(way.tags?.["contact:website"])
  ]).filter(Boolean))];
  let websiteSource = "OpenStreetMap";
  let websiteError = false;
  let conflict = null;
  if (operators.length === 1) {
    try {
      conflict = await ferryOperatorConflict(ways, operators[0]);
    } catch (error) {
      console.error("Fähranbieter konnte nicht abgeglichen werden:", error);
      websiteError = true;
    }
  }
  if (!websites.length && operators.length === 1 && !websiteError) {
    try {
      const operatorSites = await findOperatorWebsites(operators[0], countryCode);
      if (conflict) {
        websites = await findRouteWebsites(ways, [...operatorSites, ...conflict.websites]);
        websiteSource = "Wikipedia und Betreiberangaben";
      } else {
        websites = operatorSites;
        websiteSource = "Wikidata";
      }
    } catch (error) {
      console.error("Fähranbieter-Website konnte nicht ermittelt werden:", error);
      websiteError = true;
    }
  }
  return { ways, operators, websites, websiteSource, websiteError, conflict };
}

function renderWaterAndFerries(current, stages) {
  const container = $("water-ferries");
  container.replaceChildren();
  const addEntry = title => {
    const entry = document.createElement("article");
    entry.className = "ferry-entry";
    const heading = document.createElement("h3");
    heading.textContent = title;
    entry.append(heading);
    container.append(entry);
    return entry;
  };
  const addCoordinates = (entry, label, point) => {
    const line = document.createElement("p");
    line.append(document.createTextNode(`${label}: `), coordinateLink(point));
    entry.append(line);
  };
  if (current.roundTrip) {
    const ferry = addEntry(`An- und Rückreise: ${current.start.routeName}`);
    addCoordinates(ferry, current.start.origin.name, current.start.origin);
    addCoordinates(ferry, current.start.name, current.start);
    const note = document.createElement("p");
    note.textContent = "Stena Line · Fähre und Anreise zum Hafen nicht in den Routenkilometern oder Fahrzeiten enthalten.";
    ferry.append(note, createLink("Fährdienst und Fahrplan ↗", current.start.url));
  }
  const waterStops = current.selected.filter(place => place.water);
  if (waterStops.length) {
    const water = addEntry("Gewässer an Etappenzielen");
    waterStops.forEach(place => {
      const line = document.createElement("p");
      line.append(document.createTextNode(`${place.water} · ${place.name} · Koordinaten des Etappenziels: `), coordinateLink(place));
      water.append(line);
    });
  }
  const segments = TravelPlanner.ferrySegments(current.route);
  if (!segments.length) {
    const note = document.createElement("p");
    const hasRoadSteps = current.route.legs.some(leg => (leg.steps || []).length);
    note.textContent = hasRoadSteps
      ? "Auf der berechneten Straßenroute wurde keine weitere Fährfahrt ausgewiesen. Gewässer und Brücken werden nicht vollständig erkannt."
      : "Für die geschätzte Verbindung liegen keine Daten zur automatischen Fährprüfung vor.";
    container.append(note);
    return;
  }
  segments.forEach(segment => {
    let remaining = segment.legIndex;
    let groupIndex = 0;
    while (groupIndex < stages.length && remaining >= stages[groupIndex].legs.length) {
      remaining -= stages[groupIndex].legs.length;
      groupIndex++;
    }
    const prefix = stages[groupIndex] ? `Tag ${stages[groupIndex].day} · ` : "";
    const entry = addEntry(`${prefix}Fähre: ${segment.name}`);
    const coords = segment.coordinates;
    if (coords.length >= 2) {
      addCoordinates(entry, "Abfahrt, ungefähr", { lon: coords[0][0], lat: coords[0][1] });
      addCoordinates(entry, "Ankunft, ungefähr", { lon: coords[coords.length - 1][0], lat: coords[coords.length - 1][1] });
    } else {
      const missing = document.createElement("p");
      missing.textContent = "Fährkoordinaten sind in den Routingdaten nicht verfügbar.";
      entry.append(missing);
    }
    const routing = document.createElement("p");
    routing.textContent = `${formattedDistance(segment.distance)} · ca. ${formattedDuration(segment.duration)} laut Routing, kein Fahrplan.`;
    const info = document.createElement("p");
    info.setAttribute("aria-live", "polite");
    info.textContent = "Fährdienst wird gesucht …";
    entry.append(routing, info);
    const cacheKey = JSON.stringify([segment.name, segment.coordinates]);
    if (!current.ferryCache.has(cacheKey)) {
      const request = findFerryDetails(segment, current.country.countryCode).catch(error => {
        current.ferryCache.delete(cacheKey);
        throw error;
      });
      current.ferryCache.set(cacheKey, request);
    }
    current.ferryCache.get(cacheKey).then(result => {
      if (!entry.isConnected || trip !== current) return;
      info.replaceChildren(document.createTextNode(result.operators.length
        ? `Betreiber laut OpenStreetMap (möglicherweise veraltet): ${result.operators.join(", ")}. `
        : "Betreiber nicht eindeutig in den Kartendaten hinterlegt. "));
      if (result.conflict) info.append(document.createTextNode(`${result.conflict.message} Bitte Betreiber und Fahrplan prüfen. `));
      if (result.websites.length) {
        result.websites.forEach((url, index) => {
          if (index) info.append(document.createTextNode(" · "));
          info.append(createLink(`Anbieterwebsite (${result.websiteSource}) ↗`, url));
        });
      } else {
        info.append(document.createTextNode(result.websiteError
          ? "Anbieterwebsite konnte nicht abgerufen werden."
          : "Keine eindeutige Anbieterwebsite hinterlegt."));
      }
      result.ways.slice(0, 3).forEach(way => {
        info.append(document.createTextNode(" · "), createLink("Fährstrecke in OpenStreetMap ↗", `https://www.openstreetmap.org/way/${way.id}`));
      });
    }).catch(error => {
      console.error("Fährdetails konnten nicht geladen werden:", error);
      if (entry.isConnected) info.textContent = "Fährdienst und Website konnten nicht geladen werden. Bitte selbst prüfen.";
    });
  });
}

function matchingSights(current) {
  const search = $("sight-search").value.trim().toLocaleLowerCase("de");
  return current.sights.filter(place =>
    (current.interest === "all" || (place.interests || TravelPlanner.classifyPlace(place.name, [])).includes(current.interest)) &&
    place.name.toLocaleLowerCase("de").includes(search)
  );
}

function renderSightMarkers(current, fit = false) {
  if (!map || !sightMarkers || trip !== current) return;
  sightMarkers.clearLayers();
  matchingSights(current).forEach(place => {
    const popup = document.createElement("div");
    popup.className = "sight-popup";
    const title = document.createElement("strong");
    title.textContent = place.name;
    const distance = document.createElement("p");
    distance.textContent = `${formattedDistance(place.roadDistance)} Straßenstrecke · ca. ${formattedDuration(place.roadDuration)}`;
    const choose = document.createElement("button");
    choose.type = "button";
    choose.className = "filter";
    choose.textContent = "Zur Route hinzufügen";
    choose.disabled = current.routing;
    choose.addEventListener("click", () => changeWaypoint(current, place, { checked: true }));
    popup.append(title, distance, choose);
    L.marker([place.lat, place.lon], {
      icon: L.divIcon({ className: "sight-flag-icon", html: '<span aria-hidden="true">⚑</span>', iconSize: [32, 34], iconAnchor: [4, 30] }),
      title: `Sehenswürdigkeit: ${place.name}`, alt: `Sehenswürdigkeit: ${place.name}`, keyboard: true
    }).bindPopup(popup).on("popupopen", () => { choose.disabled = current.routing; }).addTo(sightMarkers);
  });
  if (fit) {
    const bounds = L.featureGroup([mapRoutes, sightMarkers, stayMarkers]).getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 13 });
  }
}

function renderStayMarkers(current, fit = false) {
  if (!map || !stayMarkers || trip !== current) return;
  stayMarkers.clearLayers();
  const group = current.mapStays;
  if (group) group.places.forEach(place => {
    const popup = document.createElement("div");
    popup.className = "sight-popup";
    const title = document.createElement("strong");
    title.textContent = place.name;
    const distance = document.createElement("p");
    distance.textContent = stayRoadText(place, "von der Sehenswürdigkeit");
    const next = document.createElement("p");
    next.textContent = nextRoadText(place, group.next, group.nextError, group.limit);
    const choose = document.createElement("button");
    choose.type = "button";
    choose.className = "filter";
    const active = current.activeOvernights.get(group.key)?.id === place.id;
    choose.textContent = active ? "Ausgewählt" : "Hier übernachten";
    choose.disabled = current.routing || active;
    choose.addEventListener("click", () => changeOvernight(current, group.sight, place));
    popup.append(title, distance, next, choose);
    L.marker([place.lat, place.lon], {
      icon: L.divIcon({ className: "stay-map-icon", html: '<span aria-hidden="true">H</span>', iconSize: [27, 27], iconAnchor: [13, 13] }),
      title: `Unterkunft: ${place.name}`, alt: `Unterkunft: ${place.name}`, keyboard: true
    }).bindPopup(popup).on("popupopen", () => { choose.disabled = current.routing || active; }).addTo(stayMarkers);
  });
  if (fit) {
    const bounds = L.featureGroup([mapRoutes, sightMarkers, stayMarkers]).getBounds();
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 13 });
  }
}

function renderMap(current) {
  if (!window.L) throw new Error("Die Kartenbibliothek konnte nicht geladen werden. Internetverbindung prüfen.");
  if (map) map.remove();
  map = L.map("map");
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap-Mitwirkende</a>'
  }).addTo(map);
  const estimate = current.transport === "train" || current.transport === "plane";
  mapRoutes = L.featureGroup().addTo(map);
  if (current.roadAlternatives) {
    current.roadAlternatives.routes.forEach((route, index) => {
      if (index === current.roadAlternatives.selected) return;
      L.geoJSON(route.geometry, { style: { color: "#c27a57", weight: 4, opacity: 0.85, dashArray: "7 8" } })
        .on("click", () => selectRoadAlternative(current, index)).addTo(mapRoutes);
    });
  }
  L.geoJSON(current.route.geometry, { style: { color: "#628fae", weight: 5, opacity: 0.9, dashArray: estimate ? "8 9" : null } }).addTo(mapRoutes);
  if (current.route.groundGeometry) {
    L.geoJSON(current.route.groundGeometry, { style: { color: "#355f82", weight: 5, opacity: 0.9 } }).addTo(mapRoutes);
  }
  sightMarkers = L.featureGroup().addTo(map);
  stayMarkers = L.featureGroup().addTo(map);
  renderStayMarkers(current);
  renderSightMarkers(current, true);
  current.route.points.forEach((point, index) => {
    const text = document.createElement("span");
    text.textContent = `${index + 1}. ${point.name}`;
    L.marker([point.lat, point.lon]).addTo(map).bindPopup(text);
  });
  requestAnimationFrame(() => map.invalidateSize());
}

function renderRoadAlternatives(current) {
  const select = $("alternative-leg");
  const button = $("find-alternatives");
  const canRoute = ["car", "camper"].includes(current.transport) || current.localTransport === "car";
  const oldValue = select.value;
  select.replaceChildren();
  if (canRoute) {
    current.route.legs.forEach((leg, index) => {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = `${current.route.points[index].name} → ${current.route.points[index + 1].name}`;
      select.append(option);
    });
    if ([...select.options].some(option => option.value === oldValue)) select.value = oldValue;
  }
  select.disabled = !canRoute || current.routing || current.altSearching || !select.options.length;
  button.disabled = select.disabled;
  $("alternatives-status").textContent = canRoute
    ? current.alternativeMessage || "Wähle einen Abschnitt. Der Routingdienst liefert nicht für jede Strecke Alternativen."
    : "Alternative Straßenwege sind derzeit nur für Auto- und Wohnmobilreisen verfügbar.";
  const list = $("alternatives-list");
  list.replaceChildren();
  current.roadAlternatives?.routes.forEach((route, index) => {
    const choice = document.createElement("button");
    choice.type = "button";
    choice.className = "filter";
    choice.setAttribute("aria-pressed", String(index === current.roadAlternatives.selected));
    const leg = route.legs[current.roadAlternatives.legIndex];
    choice.textContent = `${index ? `Alternative ${index}` : "Bisheriger Weg"}: ${formattedDistance(leg.distance)} · ${formattedDuration(leg.duration)} (gesamt ${formattedDistance(route.distance)})`;
    choice.disabled = current.routing || current.altSearching;
    choice.addEventListener("click", () => selectRoadAlternative(current, index));
    list.append(choice);
  });
}

function selectRoadAlternative(current, index) {
  if (trip !== current || current.routing || current.altSearching || !current.roadAlternatives?.routes[index]) return;
  current.roadAlternatives.selected = index;
  current.route = current.roadAlternatives.routes[index];
  renderRoute(current);
  statusMessage.className = "status";
  statusMessage.textContent = "Der Straßenweg wurde ausgewählt; Etappen, Zeiten und Karte sind aktualisiert.";
}

async function findRoadAlternatives(current, index) {
  if (trip !== current || current.routing || current.altSearching) return;
  const base = current.route;
  const start = base.points[index];
  const end = base.points[index + 1];
  if (!start || !end || !base.legs[index]) throw new Error("Bitte einen gültigen Straßenabschnitt auswählen.");
  const token = (current.altToken || 0) + 1;
  current.altToken = token;
  current.altSearching = true;
  current.alternativeMessage = "Alternative Straßenwege werden gesucht …";
  renderRoadAlternatives(current);
  try {
    const originalGeometry = JSON.stringify(TravelPlanner.roadLegCoordinates(base.legs[index]));
    const coordinates = `${start.lon},${start.lat};${end.lon},${end.lat}`;
    const data = await getJson(`https://router.project-osrm.org/route/v1/driving/${coordinates}?alternatives=3&overview=full&geometries=geojson&steps=true`);
    if (data.code !== "Ok" || !Array.isArray(data.routes) || !data.routes.length) throw new Error("Der Routingdienst lieferte keine gültige Antwort.");
    if (trip !== current || current.altToken !== token || current.route !== base) return;
    const routes = [base];
    let excluded = 0;
    const geometries = new Set([originalGeometry]);
    for (const candidate of data.routes) {
      const geometry = JSON.stringify(TravelPlanner.roadLegCoordinates(candidate.legs?.[0]));
      if (geometries.has(geometry)) continue;
      geometries.add(geometry);
      let route;
      try {
        route = TravelPlanner.replaceRoadLeg(base, index, candidate);
      } catch (error) {
        if (!error.message.includes("abweichende Straßenanschlüsse")) throw error;
        excluded++;
        continue;
      }
      const skipArrival = !current.roundTrip && current.destinationIsCountry;
      const outside = TravelPlanner.outsidePlanLegs(route, current.selected, current.limit, skipArrival ? 1 : 0, current.sightLimits);
      if (outside.sights.length || outside.stays.length) {
        excluded++;
        continue;
      }
      routes.push(route);
    }
    current.roadAlternatives = routes.length > 1 ? { routes, selected: 0, legIndex: index } : null;
    current.alternativeMessage = routes.length > 1
      ? `${routes.length - 1} alternative(r) Straßenweg(e) für ${start.name} → ${end.name}; gestrichelt auf der Karte. Zeiten ohne Pausen.`
      : "Für diesen Abschnitt wurde kein alternativer Straßenweg gefunden.";
    if (excluded) current.alternativeMessage += ` ${excluded} Weg(e) wegen Entfernungsgrenze oder abweichender Anschlüsse ausgeschlossen.`;
    renderRoute(current);
  } catch (error) {
    if (trip !== current || current.altToken !== token) return;
    console.error("Alternative Straßenwege konnten nicht geladen werden:", error);
    current.alternativeMessage = `Alternative Straßenwege konnten nicht geladen werden: ${error.message}`;
    current.roadAlternatives = null;
  } finally {
    if (trip === current && current.altToken === token) {
      current.altSearching = false;
      renderRoadAlternatives(current);
    }
  }
}

function renderPlannedSights(current) {
  const list = $("planned-sights-list");
  list.replaceChildren();
  $("planned-sights").hidden = !current.planned.length;
  const active = new Set(current.selected.map(TravelPlanner.sightKey));
  current.planned.forEach(sight => {
    const key = TravelPlanner.sightKey(sight);
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = !current.skippedSights.has(key);
    input.disabled = current.routing;
    input.addEventListener("change", () => changeWaypoint(current, sight, input));
    const text = document.createElement("span");
    text.textContent = sight.name;
    if (input.checked && !active.has(key)) {
      const note = document.createElement("small");
      note.textContent = " – nicht eingeplant: Entfernung oder keine Route";
      text.append(note);
    }
    label.append(input, text);
    list.append(label);
  });
}

function renderLegs(current, stages) {
  const container = $("legs");
  current.imageObservers.forEach(observer => observer.disconnect());
  current.imageObservers = [];
  container.replaceChildren();
  if (current.roundTrip && !current.selected.length) {
    const empty = document.createElement("p");
    empty.className = "sub-status";
    empty.textContent = "Keine Sehenswürdigkeit eingeplant. Wähle unten ein Ziel aus oder ändere die Entfernungsgrenze.";
    container.append(empty);
    if (current.days >= 2) {
      const free = document.createElement("p");
      free.className = "free-days";
      free.textContent = `${current.days === 2 ? "Tag 2" : `Tag 2–${current.days}`} · Freie Tage; keine Unterkunft eingeplant.`;
      container.append(free);
    }
    return;
  }
  const selectedKeys = new Set(current.selected.map(TravelPlanner.sightKey));
  const dayTotals = new Map();
  stages.forEach(stage => {
    const total = dayTotals.get(stage.day) || { distance: 0, duration: 0 };
    total.distance += stage.distance;
    total.duration += stage.duration;
    dayTotals.set(stage.day, total);
  });
  const addFreeDays = (first, last, text) => {
    if (last < first) return;
    const note = document.createElement("p");
    note.className = "free-days";
    note.textContent = `${first === last ? `Tag ${first}` : `Tag ${first}–${last}`} · ${text}`;
    container.append(note);
  };
  stages.forEach((group, index) => {
    const { sight, start, stay, legs, distance, duration, day, nights } = group;
    const previous = stages[index - 1];
    if (!previous) addFreeDays(current.roundTrip ? 2 : 1, day - 1, "Freie Tage; keine Unterkunft eingeplant.");
    else if (day > previous.day + 1) {
      const lastStayDay = previous.stay ? Math.min(day - 1, previous.day + previous.nights - 1) : previous.day;
      if (previous.stay) addFreeDays(previous.day + 1, lastStayDay, `Aufenthalt bei ${previous.stay.name}.`);
      addFreeDays(lastStayDay + 1, day - 1, "Freie Tage; keine Unterkunft eingeplant.");
    }
    if (!previous || previous.day !== day) {
      const heading = document.createElement("h3");
      heading.className = "day-heading";
      const total = dayTotals.get(day);
      heading.textContent = `Tag ${day} · ${formatDate(TravelPlanner.addDays(current.departure, day))} · ${formattedDistance(total.distance)} · ca. ${formattedDuration(total.duration)} Fahrt`;
      container.append(heading);
    }
    const isSight = selectedKeys.has(TravelPlanner.sightKey(sight));
    const stageLimit = start.stayFor ? (current.sightLimits.get(start.stayFor) ?? current.limit) : null;
    const overLimit = isSight && stageLimit !== null && legs[0].distance > stageLimit * 1000;
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    const summaryText = document.createElement("span");
    const returning = current.localRoundTrip && index === stages.length - 1 &&
      sight.lat === current.destination.lat && sight.lon === current.destination.lon;
    const destination = returning
      ? `${start.name} → Rückkehr zum Ankunftsort (${sight.name})`
      : `${start.name} → ${sight.name}${sight.themeStopover ? " (Zwischenstopp)" : ""}${stay ? ` → ${stay.name}` : ""}`;
    summaryText.textContent = `Tag ${day} · ${formatDate(TravelPlanner.addDays(current.departure, day))} · ${destination} · ${formattedDistance(distance)} · ${formattedDuration(duration)}`;
    if (stay) summaryText.textContent += ` · ${nights} ${nights === 1 ? "Nacht" : "Nächte"}`;
    if (overLimit) summaryText.textContent += ` · Achtung: über ${stageLimit} km ab Unterkunft`;
    if (isSight) summary.append(createSightImage(current, sight));
    summary.append(summaryText);
    const body = document.createElement("div");
    body.className = "leg-body";
    const metrics = document.createElement("p");
    metrics.textContent = `${formattedDistance(distance)} · ca. ${formattedDuration(duration)}`;
    const note = document.createElement("p");
    if (current.transport === "train" || current.transport === "plane") note.textContent = legs[0].flight
      ? "Grobe Luftlinien-Schätzung einschließlich pauschal 2 Stunden für Abfertigung/Transfer. Keine Flugverbindung; der Startpunkt ist kein automatisch ermittelter Abflughafen."
      : index > 0 && current.localTransport === "car" ? "Straßenroute mit PKW-Profil, ohne Pausen und aktuelle Verkehrslage." : "Grobe Luftlinien-basierte Zugschätzung, keine Fahrplanauskunft.";
    else note.textContent = "Straßenroute mit PKW-Profil; Dauer ohne Pausen und ohne aktuelle Verkehrslage.";
    body.append(metrics, note);
    if (current.localRoundTrip && current.localTransport === "train" && index > 0) {
      body.append(createLink("Zugverbindung für diese Teilstrecke prüfen ↗", transitSearchUrl(start, sight)));
      if (stay) body.append(createLink("Zugverbindung zur Unterkunft prüfen ↗", transitSearchUrl(sight, stay)));
    }
    if (returning) {
      const returnNote = document.createElement("p");
      returnNote.textContent = "Die Rundreise führt zurück zum Ankunftsort der Anreise.";
      body.append(returnNote);
    }
    if (overLimit) {
      const warning = document.createElement("p");
      warning.className = "sub-status error";
      warning.textContent = `Die Etappe von der Unterkunft zur Sehenswürdigkeit beträgt ${formattedDistance(legs[0].distance)} und überschreitet die gewählte Grenze von ${stageLimit} km. Das Ziel bleibt eingeplant.`;
      body.append(warning);
    }
    if (stay) {
      const detour = document.createElement("p");
      detour.textContent = `Zur Unterkunft: ${formattedDistance(legs[1].distance)} · ca. ${formattedDuration(legs[1].duration)} ${nights} ${nights === 1 ? "Nacht" : "Nächte"}; Abreise am Tag ${day + nights} (${formatDate(TravelPlanner.addDays(current.departure, day + nights))}). Die nächste Etappe beginnt dort.`;
      body.append(detour);
    }
    if (isSight && sight.url) body.append(createLink("Ort auf OpenStreetMap ansehen ↗", sight.url));
    else if (current.roundTrip && sight.url) body.append(createLink("Fährverbindung prüfen ↗", sight.url));
    if (isSight) {
      const key = TravelPlanner.sightKey(sight);
      const dayLabel = document.createElement("label");
      dayLabel.className = "field stage-stay-type";
      const dayText = document.createElement("span");
      dayText.textContent = "TAG DIESER SEHENSWÜRDIGKEIT";
      const dayInput = document.createElement("input");
      dayInput.type = "number";
      dayInput.min = "1";
      dayInput.max = "100000";
      dayInput.step = "1";
      dayInput.required = true;
      dayInput.value = day;
      dayInput.disabled = current.routing;
      dayInput.addEventListener("change", () => changeStageDay(current, stages, index, dayInput));
      dayLabel.append(dayText, dayInput);
      body.append(dayLabel);
      const removeSight = document.createElement("button");
      removeSight.type = "button";
      removeSight.className = "filter";
      removeSight.textContent = "Sehenswürdigkeit überspringen";
      removeSight.disabled = current.routing;
      removeSight.addEventListener("click", () => changeWaypoint(current, sight, { checked: false }));
      body.append(removeSight);
      body.append(createSightAlternatives(current, sight));
      const panel = createStayPanel(current, sight);
      body.append(panel.element);
      details.addEventListener("toggle", () => {
        if (!details.isConnected || trip !== current) return;
        if (details.open) {
          current.expandedSights.add(key);
          current.mapStays = { key, sight, places: [] };
          renderStayMarkers(current);
          panel.load();
        } else {
          current.expandedSights.delete(key);
          if (current.mapStays?.key === key) {
            current.mapStays = null;
            renderStayMarkers(current);
          }
        }
      });
      details.open = current.expandedSights.has(key);
    }
    details.append(summary, body);
    container.append(details);
  });
  const last = stages[stages.length - 1];
  if (last) {
    if (last.stay) addFreeDays(last.day + 1, last.day + last.nights - 1, `Aufenthalt bei ${last.stay.name}.`);
    addFreeDays(last.day + Math.max(1, last.nights), current.days, "Nach der letzten Etappe frei; keine weiteren Aktivitäten eingeplant.");
  }
}

function renderRoute(current) {
  const route = current.route;
  $("redistribute-now").disabled = current.routing;
  const road = current.transport === "car" || current.transport === "camper";
  const drivingTime = road ? route.duration : route.roadDuration || 0;
  const groups = current.roundTrip && !current.selected.length ? [] : TravelPlanner.groupLegs(route);
  const { stages, totalDays } = TravelPlanner.scheduleLegs(groups, current.activeOvernights, current.roundTrip ? 2 : 1, current.dayGaps);
  const dailyDriving = new Map();
  stages.forEach(stage => dailyDriving.set(stage.day, (dailyDriving.get(stage.day) || 0) + stage.duration));
  const pauses = current.roundTrip
    ? [...dailyDriving.values()].reduce((total, duration) => total + TravelPlanner.breakMinutes(duration), 0)
    : TravelPlanner.breakMinutes(drivingTime);
  const localLabel = road ? "" : ` · vor Ort: ${current.localTransport === "car" ? "Auto / Mietwagen" : "Zug"}`;
  $("resolved-route").textContent = current.roundTrip
    ? `${current.start.name} → ${current.tourName} → ${current.destination.name} · ${groups.length} Straßenetappe${groups.length === 1 ? "" : "n"} · ${labels[current.transport]}`
    : `${current.localRoundTrip ? `${current.start.name} → ${current.destination.name} · ${current.tourName ? `${current.tourName} ` : ""}Rundreise ab und zurück am Ankunftsort` : current.start.name + " → " + current.destination.name} · Zielland: ${current.country.name} · ${labels[current.transport]}${localLabel}`;
  const themes = $("route-themes");
  themes.hidden = !(current.roundTrip || current.tourName);
  if (current.roundTrip || current.tourName) {
    const selected = current.tourInterests.map(value => themeLabels[value]).join(", ") || "Alle Themen";
    const stopovers = current.selected.filter(place => place.themeStopover).length;
    const added = current.selected.filter(place => place.autoAdded).length;
    themes.textContent = `Themen dieser Rundreise: ${selected}. ${stopovers} zusätzliche Zwischenstopp(s), ${added} automatisch ergänzte Sehenswürdigkeit(en). Alternativen können andere Themen haben. Änderungen an der Themenauswahl gelten erst nach „Rundreise anzeigen“.`;
  }
  $("distance-label").textContent = current.roundTrip || current.localRoundTrip ? "RUNDREISE" : "ENTFERNUNG · EINFACH";
  $("distance").textContent = formattedDistance(route.distance);
  $("distance-kind").textContent = road ? "Berechnete Straßenstrecke" : route.groundGeometry ? "Anreise + Straßen-Rundreise" : "Luftlinien-basierte Schätzung";
  $("drive-time").textContent = `ca. ${formattedDuration(route.duration + pauses * 60)}`;
  $("time-kind").textContent = road || route.groundGeometry
    ? `inkl. ${pauses} Min. vorgeschlagener Pausen${current.roundTrip ? " · ohne Fähre" : ""}` : "Keine Fahrplan- oder Flugdaten";
  $("travel-period").textContent = `${formatDate(current.departure)} – ${formatDate(TravelPlanner.addDays(current.departure, current.days))}`;
  $("period-kind").textContent = `Route: ${totalDays} ${totalDays === 1 ? "Tag" : "Tage"} inklusive Anreise · Gewählter Zeitraum: ${current.days} ${current.days === 1 ? "Tag" : "Tage"}`;
  $("map-kind").textContent = road ? "STRASSENROUTE" : route.groundGeometry ? "ANREISESCHÄTZUNG + STRASSENROUTE" : "GROBE SCHÄTZUNG";
  $("transport-note").textContent = road
    ? "PKW-Routing ohne Live-Verkehr. Für Wohnmobile sind Höhe, Gewicht, Fahrverbote und Eignung nicht berücksichtigt."
    : current.transport === "train"
      ? "Zug: Entfernung = Luftlinie × 1,3; Dauer bei 80 km/h. Keine Schienenroute, Fahrpläne, Umstiege oder Verfügbarkeiten. Der Startpunkt ist kein automatisch ermittelter Abfahrtsbahnhof."
      : "Flug: Luftlinie vom Startpunkt zum angegebenen Zielflughafen bei 800 km/h plus 2 Stunden pauschal. Kein automatisch ermittelter Abflughafen und keine Flugpläne.";
  if (current.localRoundTrip) $("transport-note").textContent += " Die Rückreise vom Zielland nach Deutschland ist nicht berechnet.";
  if (current.roundTrip) $("transport-note").textContent += " Ziele werden auf die nächstliegende Straße gesetzt; Wege zu Fuß und Parkmöglichkeiten sind nicht berechnet.";
  if (!road) $("transport-note").textContent += current.localTransport === "car"
    ? " Wege im Zielland: PKW-Straßenroute zurück zum eingegebenen Ankunftsort; keine Mietwagenbuchung."
    : " Wege im Zielland: Zugschätzung mit Luftlinie × 1,3 und 80 km/h. Zugverbindungen je Teilstrecke über den Verbindungscheck prüfen.";
  $("pause-note").textContent = road || route.groundGeometry
    ? `Pausenvorschlag: 15 Minuten nach jeweils 2 Stunden reiner Fahrt (${pauses} Minuten insgesamt${current.roundTrip ? ", je Tagesetappe berechnet" : ""}). Keine gesetzlichen Lenkzeiten und keine konkreten Rastplätze.`
    : "Keine Ruhepausen berechnet. Umstiegs-, Transfer- und Wartezeiten können deutlich abweichen.";
  const hasFerry = route.legs.some(leg => (leg.steps || []).some(step => step.mode === "ferry"));
  if (current.roundTrip) {
    const dailyDistance = new Map();
    stages.forEach(stage => dailyDistance.set(stage.day, (dailyDistance.get(stage.day) || 0) + stage.distance));
    const longDays = [...dailyDistance.values()].filter(distance => distance > 200000).length;
    $("ferry-note").replaceChildren(
      document.createTextNode(`Tag 1: Anreise mit der Fähre ${current.start.routeName}. ${groups.length ? `Die ${groups.length} Straßenetappe${groups.length === 1 ? " beginnt" : "n beginnen"} ab Tag 2. ` : "Wähle mindestens eine Sehenswürdigkeit für die Straßenroute. "}Die Rückfahrt zum Terminal kann die gewählte Entfernungsgrenze überschreiten. Fährzeiten, Anreise zum Hafen und Rücküberfahrt sind nicht berechnet; Buchung, Fahrplan und Fahrzeugmaße bitte prüfen. ${longDays ? `${longDays} Tag(e) liegen über 200 km. ` : ""}`),
      createLink("Fährverbindung beim Anbieter prüfen ↗", current.start.url)
    );
  } else {
    $("ferry-note").textContent = hasFerry
      ? "Ein möglicher Fährabschnitt wurde erkannt. Fahrplan und Fahrzeugbedingungen prüfen; die Daten können unvollständig sein."
      : "Fährverbindungen sind in dieser Auswertung nicht zuverlässig erkennbar. Bitte selbst prüfen.";
  }
  const hiddenSights = current.planned.length - current.skippedSights.size - current.selected.length;
  const hiddenStays = [...current.overnights.keys()].filter(key => !current.skippedSights.has(key) && !current.activeOvernights.has(key)).length;
  const extraDays = totalDays > current.days
    ? ` Die Route benötigt ${totalDays} Tage einschließlich Anreise und überschreitet damit den angezeigten Reisezeitraum.` : "";
  $("distance-filter-status").textContent = `Standard: ${current.limit} km Straßenstrecke. In jeder Sehenswürdigkeit kannst du die Grenze ändern. Eine längere Fahrt von der Unterkunft zum nächsten Ziel bleibt mit Warnung eingeplant; ohne Unterkunft wird die Grenze zum nächsten Ziel angewendet. Die Anreise ins Zielland ist ausgenommen. ${hiddenSights} geplante Sehenswürdigkeit(en) und ${hiddenStays} gespeicherte Unterkunft/Unterkünfte sind durch den Filter oder fehlende Routen ausgeblendet.${current.unroutable ? ` Für ${current.unroutable} davon wurde keine Straßenroute gefunden.` : ""}${extraDays}`;
  renderPlannedSights(current);
  renderLegs(current, stages);
  renderWaterAndFerries(current, stages);
  renderRoadAlternatives(current);
  renderMap(current);
}

async function nearbySightCandidates(start, countryCode, limit, seen) {
  const swedish = countryCode === "se";
  const queries = [
    ["museum", "tourism:museum"],
    [swedish ? "slott" : "castle", "historic:castle"],
    [swedish ? "utsikt" : "viewpoint", "tourism:viewpoint"],
    [swedish ? "sevärdhet" : "attraction", "tourism:attraction"],
    [swedish ? "vattenfall" : "waterfall", "natural:waterfall"],
    [swedish ? "nationalpark" : "national park", "boundary:national_park"],
    [swedish ? "naturreservat" : "nature reserve", "leisure:nature_reserve"]
  ];
  const responses = await Promise.allSettled(queries.map(([query, tag]) => limitedLookup(async () => {
    const params = new URLSearchParams({ q: query, lat: String(start.lat), lon: String(start.lon),
      bbox: staySearchBounds(start, limit), limit: "35", lang: "de", osm_tag: tag });
    const data = await getJson(`https://photon.komoot.io/api/?${params}`, { signal: AbortSignal.timeout(12000) });
    if (!Array.isArray(data.features)) throw new Error("Ungültige Antwort von Photon.");
    return data.features;
  })));
  const failures = responses.filter(response => response.status === "rejected");
  failures.forEach(response => console.error("Sehenswürdigkeitensuche fehlgeschlagen:", response.reason));
  if (failures.length === responses.length) {
    const radius = Math.min(limit, 50);
    try {
      if (!/^[a-z]{2}$/.test(countryCode)) throw new Error("Ungültiger Ländercode.");
      const country = countryCode.toUpperCase();
      const around = `(area.country)(around:${radius * 1000},${start.lat},${start.lon})`;
      const query = `[out:json][timeout:20];area["ISO3166-1"="${country}"]["admin_level"="2"]->.country;(` +
        `nwr${around}["name"]["tourism"~"^(museum|viewpoint|attraction)$"];` +
        `nwr${around}["name"]["historic"="castle"];` +
        `nwr${around}["name"]["natural"="waterfall"];` +
        `nwr${around}["name"]["waterway"="waterfall"];` +
        `nwr${around}["name"]["boundary"="national_park"];` +
        `nwr${around}["name"]["leisure"="nature_reserve"];);out center;`;
      const params = new URLSearchParams({ data: query });
      const data = await limitedLookup(() => getJson(`https://ovp.dresel.systems/api/interpreter?${params}`, {
        signal: AbortSignal.timeout(25000)
      }));
      if (data.remark) throw new Error(`Unvollständige OpenStreetMap-Antwort: ${data.remark}`);
      const places = TravelPlanner.countrySights(data.elements).filter(place => {
        const key = TravelPlanner.sightKey(place);
        if (seen.has(key) || TravelPlanner.distanceKm(start, place) > radius) return false;
        seen.add(key);
        return true;
      }).sort((a, b) => TravelPlanner.distanceKm(start, a) - TravelPlanner.distanceKm(start, b));
      const limited = places.length > 75;
      return { places: places.slice(0, 75), failed: 0, total: responses.length, fallback: true, radius, limited };
    } catch (error) {
      console.error("Alternative Sehenswürdigkeitensuche fehlgeschlagen:", error);
      return { places: [], failed: failures.length, total: responses.length, fallbackFailed: true };
    }
  }
  const types = { N: "node", W: "way", R: "relation" };
  const elements = responses.flatMap(response => response.status === "fulfilled" ? response.value : []).flatMap(feature => {
    const properties = feature.properties || {};
    const [lon, lat] = feature.geometry?.coordinates || [];
    const type = types[properties.osm_type];
    const id = `${type}/${properties.osm_id}`;
    if (!type || !Number.isSafeInteger(properties.osm_id) || typeof properties.name !== "string" || !properties.name.trim() ||
        !Number.isFinite(lat) || !Number.isFinite(lon) || seen.has(id) ||
        properties.countrycode?.toLowerCase() !== countryCode ||
        TravelPlanner.distanceKm(start, { lat, lon }) > limit) return [];
    seen.add(id);
    return [{ type, id: properties.osm_id, lat, lon, tags: {
      name: properties.name, [properties.osm_key]: properties.osm_value
    } }];
  });
  return { places: TravelPlanner.countrySights(elements), failed: failures.length, total: responses.length };
}

function plannedSightIds(current) {
  return sightIds(current.planned);
}

function sightIds(places) {
  return new Set(places.flatMap(place => [
    TravelPlanner.sightKey(place), place.url?.match(/\/(node|way|relation)\/(\d+)$/)?.slice(1).join("/")
  ]).filter(Boolean));
}

async function expandRoundTrip(current, planned, target) {
  if (planned.length >= target) return planned;
  const seen = sightIds(planned);
  const candidates = current.alternativePool.filter(place => {
    const key = TravelPlanner.sightKey(place);
    const osm = place.url?.match(/\/(node|way|relation)\/(\d+)$/)?.slice(1).join("/");
    if (seen.has(key) || (osm && seen.has(osm)) ||
        (current.tourInterests.length && !place.interests.some(interest => current.tourInterests.includes(interest)))) return false;
    seen.add(key);
    if (osm) seen.add(osm);
    return true;
  });
  if (!candidates.length) return planned;
  const points = [current.start, ...planned, current.destination, ...candidates];
  const coordinates = points.map(point => `${point.lon},${point.lat}`).join(";");
  const data = await getJson(`https://router.project-osrm.org/table/v1/driving/${coordinates}?annotations=distance`);
  return TravelPlanner.addRouteCandidates(current.start, planned, current.destination, candidates, data, current.limit, target);
}

async function loadSights(current, version) {
  const request = ++current.sightRequest;
  const start = discoveryStart(current);
  const last = current.selected[current.selected.length - 1];
  const limit = last ? sightLimit(current, last) : current.limit;
  $("retry-sights").disabled = true;
  $("sights-status").className = "sub-status";
  $("sights-status").textContent = "Sehenswürdigkeiten und Straßenrouten werden gesucht …";
  current.sights = [];
  $("sights").replaceChildren();
  $("more-sights").hidden = true;
  renderSightMarkers(current);
  try {
    const found = await nearbySightCandidates(start, current.country.countryCode, limit, plannedSightIds(current));
    const activeKeys = new Set(current.selected.map(TravelPlanner.sightKey));
    const hidden = current.planned.filter(place => !activeKeys.has(TravelPlanner.sightKey(place)) &&
      TravelPlanner.distanceKm(start, place) <= limit);
    const knownIds = sightIds([...current.planned, ...found.places]);
    const local = current.alternativePool.filter(place => {
      const key = TravelPlanner.sightKey(place);
      const osm = place.url?.match(/\/(node|way|relation)\/(\d+)$/)?.slice(1).join("/");
      if (knownIds.has(key) || (osm && knownIds.has(osm)) || TravelPlanner.distanceKm(start, place) > limit) return false;
      knownIds.add(key);
      if (osm) knownIds.add(osm);
      return true;
    });
    const candidates = [...hidden, ...local, ...found.places];
    const result = await roadCandidates(start, candidates, limit);
    if (version !== generation || request !== current.sightRequest || trip !== current) return;
    current.sights = result.places;
    current.sightsShown = 60;
    renderSights(current);
    renderSightMarkers(current, true);
    $("sights-status").textContent = `${current.sights.length} Vorschläge bis ${limit} km Straßenstrecke ab ${start.name}. ${found.fallbackFailed ? "Photon und die alternative Online-Suche sind nicht erreichbar; nur vorhandene gespeicherte Ziele werden angezeigt. Bitte Suche erneut versuchen. " : found.fallback ? `Photon ist nicht erreichbar; alternative OpenStreetMap-Suche im Umkreis von ${found.radius} km Luftlinie${found.limited ? ", begrenzt auf 75 Orte" : ""}. Ergebnisse können fehlen. ` : found.failed ? "Ein Teil der Online-Suche ist fehlgeschlagen. " : ""}${result.unroutable ? `Für ${result.unroutable} weitere Orte wurde keine Straßenroute gefunden.` : ""}`;
    if (found.fallbackFailed) $("sights-status").className = "sub-status error";
  } catch (error) {
    if (version !== generation || request !== current.sightRequest || trip !== current) return;
    console.error("Sehenswürdigkeitensuche fehlgeschlagen:", error);
    $("sights-status").className = "sub-status error";
    $("sights-status").textContent = "Die Straßenentfernungen der Sehenswürdigkeiten konnten nicht berechnet werden. Bitte Suche erneut versuchen.";
  } finally {
    if (version === generation && request === current.sightRequest && trip === current) {
      $("retry-sights").disabled = current.routing;
    }
  }
}

function createSightAlternatives(current, sight) {
  const panel = document.createElement("section");
  panel.className = "stage-alternatives";
  const heading = document.createElement("h4");
  heading.textContent = "Alternative Sehenswürdigkeiten";
  const description = document.createElement("p");
  const limit = sightLimit(current, sight);
  description.textContent = `Suche bis ${limit} km Straßenstrecke ab diesem Ziel. Die Alternativen können andere Themen haben. Beim Ersetzen wird die gesamte Route erneut geprüft.`;
  const search = document.createElement("button");
  search.type = "button";
  search.className = "filter";
  search.textContent = "Alternativen suchen";
  search.disabled = current.routing;
  const status = document.createElement("p");
  status.className = "sub-status";
  status.setAttribute("aria-live", "polite");
  const list = document.createElement("div");
  list.className = "sight-grid";
  const more = document.createElement("button");
  more.type = "button";
  more.className = "filter";
  more.textContent = "Weitere Alternativen anzeigen";
  more.hidden = true;
  let request = 0;
  let places = [];
  let shown = 0;
  const renderMore = () => {
    places.slice(shown, shown + 12).forEach(place => {
      const card = document.createElement("article");
      card.className = "sight-card";
      const picture = createSightImage(current, place);
      picture.classList.add("sight-picture");
      const content = document.createElement("div");
      content.className = "sight-content";
      const name = document.createElement("h3");
      name.textContent = place.name;
      const distance = document.createElement("p");
      distance.textContent = `${formattedDistance(place.roadDistance)} Straßenstrecke ab ${sight.name} · ca. ${formattedDuration(place.roadDuration)}`;
      const coordinates = document.createElement("p");
      coordinates.className = "coordinates";
      coordinates.textContent = coordinatesText(place);
      const replace = document.createElement("button");
      replace.type = "button";
      replace.className = "filter";
      replace.textContent = "Dieses Ziel stattdessen besuchen";
      replace.disabled = current.routing;
      replace.addEventListener("click", () => replaceSight(current, sight, place));
      content.append(name, distance, coordinates);
      if (place.url) content.append(createLink("Auf OpenStreetMap ansehen ↗", place.url));
      content.append(replace);
      card.append(picture, content);
      list.append(card);
    });
    shown = Math.min(shown + 12, places.length);
    more.hidden = shown >= places.length;
  };
  more.addEventListener("click", renderMore);
  search.addEventListener("click", async () => {
    const version = ++request;
    const isCurrent = () => version === request && panel.isConnected && trip === current;
    list.replaceChildren();
    places = [];
    shown = 0;
    more.hidden = true;
    status.className = "sub-status";
    status.textContent = "Alternative Sehenswürdigkeiten und Straßenstrecken werden gesucht …";
    try {
      const seen = plannedSightIds(current);
      const local = current.alternativePool.filter(place => {
        const key = TravelPlanner.sightKey(place);
        const osm = place.url?.match(/\/(node|way|relation)\/(\d+)$/)?.slice(1).join("/");
        if (seen.has(key) || (osm && seen.has(osm)) || TravelPlanner.distanceKm(sight, place) > limit) return false;
        seen.add(key);
        if (osm) seen.add(osm);
        return true;
      });
      const nearby = await roadCandidates(sight, local, limit);
      if (!isCurrent()) return;
      places = nearby.places;
      renderMore();
      status.textContent = `${places.length} Vorschläge aus Rundreisen. Weitere Orte werden online gesucht …`;
      const found = await nearbySightCandidates(sight, current.country.countryCode, limit, seen);
      if (!isCurrent()) return;
      if (found.fallbackFailed && !places.length) throw new Error("Photon und die alternative Online-Suche sind nicht erreichbar.");
      const online = await roadCandidates(sight, found.places, limit);
      if (!isCurrent()) return;
      places = [...places, ...online.places];
      renderMore();
      status.textContent = `${places.length} Alternativen bis ${limit} km Straßenstrecke ab ${sight.name}. ${found.fallback ? `Alternative OpenStreetMap-Suche im Umkreis von ${found.radius} km Luftlinie${found.limited ? ", begrenzt auf 75 Orte" : ""}; Ergebnisse können fehlen. ` : found.failed ? "Die Online-Suche war teilweise oder vollständig nicht verfügbar; Ergebnisse können fehlen. " : ""}${nearby.unroutable + online.unroutable ? `Für ${nearby.unroutable + online.unroutable} weitere Orte wurde keine Straßenroute gefunden.` : ""}`;
    } catch (error) {
      if (!isCurrent()) return;
      console.error("Alternative Sehenswürdigkeiten konnten nicht geladen werden:", error);
      status.className = "sub-status error";
      status.textContent = `Die Suche war nicht vollständig: ${error.message}${places.length ? " Bereits gefundene Alternativen bleiben auswählbar." : ""}`;
    }
  });
  panel.append(heading, description, search, status, list, more);
  return panel;
}

async function replaceSight(current, sight, replacement) {
  if (current.routing || trip !== current) return;
  const oldKey = TravelPlanner.sightKey(sight);
  const newKey = TravelPlanner.sightKey(replacement);
  if (!current.planned.some(place => TravelPlanner.sightKey(place) === oldKey) ||
      current.planned.some(place => TravelPlanner.sightKey(place) === newKey)) {
    statusMessage.className = "status error";
    statusMessage.textContent = "Die Alternative ist bereits eingeplant oder das ursprüngliche Ziel nicht mehr vorhanden.";
    return;
  }
  const previous = { overnights: current.overnights, sightLimits: current.sightLimits, stayTypes: current.stayTypes, dayGaps: current.dayGaps };
  for (const field of ["overnights", "sightLimits", "stayTypes", "dayGaps"]) {
    current[field] = new Map(current[field]);
    if (current[field].has(oldKey)) {
      current[field].set(newKey, current[field].get(oldKey));
      current[field].delete(oldKey);
    }
  }
  const planned = current.planned.map(place => TravelPlanner.sightKey(place) === oldKey ? replacement : place);
  current.routing = true;
  submit.disabled = true;
  swedenSubmit.disabled = true;
  setRouteControlsDisabled(true);
  statusMessage.className = "status";
  statusMessage.textContent = "Die Route mit der alternativen Sehenswürdigkeit wird berechnet …";
  try {
    await applyPlan(current, planned, current.limit, newKey);
    current.alternativePool.push(sight);
    current.expandedSights.delete(oldKey);
    current.expandedSights.add(newKey);
    renderRoute(current);
    const stayMissing = current.overnights.has(newKey) && !current.activeOvernights.has(newKey);
    statusMessage.textContent = `${sight.name} wurde durch ${replacement.name} ersetzt.${stayMissing ? " Die bisherige Unterkunft ist vom neuen Ziel aus zu weit entfernt oder nicht erreichbar und bleibt vorerst ausgeblendet." : ""}`;
    loadSights(current, generation);
  } catch (error) {
    current.overnights = previous.overnights;
    current.sightLimits = previous.sightLimits;
    current.stayTypes = previous.stayTypes;
    current.dayGaps = previous.dayGaps;
    console.error("Alternative Sehenswürdigkeit konnte nicht eingeplant werden:", error);
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Alternative konnte nicht eingeplant werden: ${error.message} Die bisherige Route bleibt bestehen.`;
  } finally {
    current.routing = false;
    setRouteControlsDisabled(false);
    renderRoadAlternatives(current);
    submit.disabled = current.loading;
    swedenSubmit.disabled = current.loading;
  }
}

function renderSights(current) {
  const container = $("sights");
  current.sightObservers.forEach(observer => observer.disconnect());
  current.sightObservers = [];
  container.replaceChildren();
  const selectedIds = new Set(current.selected.map(TravelPlanner.sightKey));
  const places = matchingSights(current);
  $("more-sights").hidden = places.length <= current.sightsShown;
  if (!places.length) {
    const empty = document.createElement("p");
    empty.className = "sub-status";
    empty.textContent = "Unter den verfügbaren Vorschlägen passt kein Ort zu dieser Auswahl. Ändere den Filter oder suche erneut.";
    container.append(empty);
    renderSightMarkers(current);
    return;
  }
  places.slice(0, current.sightsShown).forEach(place => {
    const card = document.createElement("article");
    card.className = "sight-card";
    const picture = createSightImage(current, place, current.sightObservers);
    picture.classList.add("sight-picture");
    const content = document.createElement("div");
    content.className = "sight-content";
    const heading = document.createElement("h3");
    heading.textContent = place.name;
    const coordinates = document.createElement("p");
    coordinates.className = "coordinates";
    coordinates.textContent = coordinatesText(place);
    const distance = document.createElement("p");
    distance.textContent = `${formattedDistance(place.roadDistance)} Straßenstrecke · ca. ${formattedDuration(place.roadDuration)}`;
    content.append(heading, distance, coordinates, createLink("Auf OpenStreetMap ansehen ↗", place.url));
    const choose = document.createElement("label");
    choose.className = "choose";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = selectedIds.has(TravelPlanner.sightKey(place));
    input.addEventListener("change", () => changeWaypoint(current, place, input));
    choose.append(input, document.createTextNode("Als Zwischenziel auswählen"));
    content.append(choose);
    card.append(picture, content);
    container.append(card);
  });
  renderSightMarkers(current);
}

async function changeWaypoint(current, place, input) {
  if (current.routing || trip !== current) return;
  const key = TravelPlanner.sightKey(place);
  const previousSkipped = current.skippedSights;
  const exists = current.planned.some(item => TravelPlanner.sightKey(item) === key);
  const selected = input.checked && !exists ? [...current.planned, place] : current.planned;
  const maxSelected = current.roundTrip || current.tourName ? 40 : 8;
  if (selected.length > maxSelected) {
    input.checked = false;
    statusMessage.className = "status error";
    statusMessage.textContent = `Bitte höchstens ${maxSelected} Zwischenziele auswählen.`;
    return;
  }
  current.skippedSights = new Set(previousSkipped);
  if (input.checked) current.skippedSights.delete(key);
  else current.skippedSights.add(key);
  setRouteControlsDisabled(true);
  current.routing = true;
  submit.disabled = true;
  swedenSubmit.disabled = true;
  statusMessage.className = "status";
  statusMessage.textContent = "Route mit Zwischenzielen wird aktualisiert …";
  try {
    await applyPlan(current, selected, current.limit);
    renderRoute(current);
    statusMessage.textContent = "Die Route wurde aktualisiert.";
    loadSights(current, generation);
  } catch (error) {
    current.skippedSights = previousSkipped;
    input.checked = !input.checked;
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Route konnte nicht aktualisiert werden: ${error.message} Die vorherige Auswahl bleibt bestehen.`;
  } finally {
    setRouteControlsDisabled(false);
    current.routing = false;
    renderRoadAlternatives(current);
    submit.disabled = current.loading;
    swedenSubmit.disabled = current.loading;
  }
}

const stayQueries = {
  hotel: [{ query: "hotel", tag: "hotel" }, { query: "guest house", tag: "guest_house" }],
  apartment: [{ query: "apartment", tag: "apartment" }, { query: "chalet", tag: "chalet" }],
  camping: [{ query: "camping", tag: "camp_site" }, { query: "caravan", tag: "caravan_site" }]
};

function staySearchBounds(point, limit) {
  const latDelta = limit / 111;
  const minLat = Math.max(-90, point.lat - latDelta);
  const maxLat = Math.min(90, point.lat + latDelta);
  const maxAbsLat = Math.max(Math.abs(minLat), Math.abs(maxLat));
  const lonDelta = maxAbsLat >= 90 ? 180 : Math.min(180, limit / (111 * Math.cos(maxAbsLat * Math.PI / 180)));
  const crossesDateLine = point.lon - lonDelta < -180 || point.lon + lonDelta > 180;
  return [crossesDateLine ? -180 : point.lon - lonDelta, minLat, crossesDateLine ? 180 : point.lon + lonDelta, maxLat].join(",");
}

async function searchStays(point, type, countryCode, limit) {
  const queries = [...stayQueries[type]];
  if (countryCode === "se") {
    if (type === "hotel") queries.push({ query: "hotell", tag: "hotel" }, { query: "pensionat", tag: "guest_house" });
    if (type === "apartment") queries.push({ query: "stuga", tag: "chalet" }, { query: "lägenhet", tag: "apartment" });
  }
  const responses = await Promise.allSettled(queries.map(item => limitedLookup(async () => {
    const params = new URLSearchParams({
      q: item.query, lat: String(point.lat), lon: String(point.lon), bbox: staySearchBounds(point, limit),
      limit: "35", lang: "de", osm_tag: `tourism:${item.tag}`
    });
    const data = await getJson(`https://photon.komoot.io/api/?${params}`);
    if (!Array.isArray(data.features)) throw new Error("Ungültige Antwort von Photon.");
    return data.features;
  })));
  const failures = responses.filter(response => response.status === "rejected");
  failures.forEach(response => console.error("Unterkunftssuche fehlgeschlagen:", response.reason));
  let fallback = false;
  let limited = false;
  let reducedRadius = null;
  let places;
  if (failures.length === responses.length && countryCode === "se") {
    try {
      const tags = [...new Set(queries.map(item => item.tag))].join("|");
      const searchArea = async radius => {
        const timeout = radius <= 50 ? 20 : 60;
        const query = `[out:json][timeout:${timeout}];nwr["tourism"~"^(${tags})$"](around:${radius * 1000},${point.lat},${point.lon});out center;`;
        const params = new URLSearchParams({ data: query });
        const data = await limitedLookup(() => getJson(`https://ovp.dresel.systems/api/interpreter?${params}`, {
          signal: AbortSignal.timeout((timeout + 5) * 1000)
        }));
        return TravelPlanner.overpassStays(data, point, radius);
      };
      let result;
      try {
        result = await searchArea(limit);
      } catch (error) {
        if (limit <= 50) throw error;
        console.error(`Alternative Unterkunftssuche bis ${limit} km fehlgeschlagen:`, error);
        result = await searchArea(50);
        reducedRadius = 50;
      }
      places = result.places;
      limited = result.limited;
      fallback = true;
    } catch (error) {
      console.error("Alternative Unterkunftssuche fehlgeschlagen:", error);
      throw new Error("Die Unterkunftssuche über Photon und den alternativen OpenStreetMap-Dienst ist fehlgeschlagen. Bitte später erneut versuchen.");
    }
  } else if (failures.length === responses.length) {
    throw new Error("Der Unterkunftssuchdienst Photon ist nicht erreichbar oder meldet einen Fehler. Bitte später erneut versuchen.");
  } else {
    const seen = new Set();
    places = responses.flatMap(response => response.status === "fulfilled" ? response.value : []).flatMap(feature => {
      const properties = feature.properties || {};
      const [lon, lat] = feature.geometry?.coordinates || [];
      if (typeof properties.name !== "string" || !properties.name.trim() || !Number.isFinite(lat) || !Number.isFinite(lon) ||
          !["N", "W", "R"].includes(properties.osm_type) || !Number.isSafeInteger(properties.osm_id)) return [];
      const key = `${properties.osm_type}/${properties.osm_id}`;
      if (seen.has(key)) return [];
      seen.add(key);
      const place = { name: properties.name.trim(), lat, lon, city: properties.city || properties.locality || "", id: key };
      return TravelPlanner.distanceKm(point, place) <= limit ? [place] : [];
    });
  }
  let result;
  try {
    result = await roadCandidates(point, places, limit);
  } catch (error) {
    console.error("Straßenberechnung für Unterkünfte fehlgeschlagen:", error);
    throw new Error("Die Straßenentfernungen konnten nicht berechnet werden. Bitte später erneut versuchen.");
  }
  const details = await loadStayDetails(result.places);
  const sorted = details.places.sort((a, b) => Number(Boolean(b.waterfront)) - Number(Boolean(a.waterfront)) || a.roadDistance - b.roadDistance);
  return {
    places: sorted,
    unroutable: result.unroutable,
    partial: !fallback && failures.length > 0, detailsFailed: details.failed,
    fallback, limited, reducedRadius
  };
}

function staySearchStatus(result, reference, limit) {
  const message = result.places.length
    ? `${result.places.length} Vorschläge bis ${limit} km Straßenstrecke ${reference}.`
    : `Keine passenden Unterkünfte innerhalb von ${limit} km Straßenstrecke ${reference} gefunden.`;
  const warnings = [
    result.reducedRadius ? `Die Suche im gesamten Umkreis war nicht verfügbar; nur im Luftlinienradius von ${result.reducedRadius} km wurde gesucht. Weitere Unterkünfte bis ${limit} km Straßenstrecke können fehlen.` : "",
    result.fallback ? "Alternative Suche über OpenStreetMap; Ergebnisse sind unvollständig." : "",
    result.limited ? "Nur die 75 nächstgelegenen Kandidaten nach Luftlinie wurden auf Straßenentfernungen geprüft." : "",
    result.partial ? "Ein Teil der Unterkunftssuche ist fehlgeschlagen." : "",
    result.detailsFailed ? `Für ${result.detailsFailed} Plätze konnten Angaben wie die Anbieterwebsite nicht geladen werden.` : "",
    result.unroutable ? `Für ${result.unroutable} weitere Vorschläge wurde keine Straßenroute gefunden.` : ""
  ].filter(Boolean);
  return [message, ...warnings].join(" ");
}

async function loadStayDetails(places) {
  const types = { N: "node", W: "way", R: "relation" };
  for (const [prefix, type] of Object.entries(types)) {
    const batch = places.filter(place => place.id.startsWith(`${prefix}/`) && !stayDetailsCache.has(place.id));
    if (!batch.length) continue;
    const ids = batch.map(place => place.id.slice(2)).join(",");
    const request = limitedLookup(async () => {
      const data = await getJson(`https://api.openstreetmap.org/api/0.6/${type}s.json?${type}s=${ids}`, {
        signal: AbortSignal.timeout(15000)
      });
      if (!Array.isArray(data.elements)) throw new Error("Ungültige OpenStreetMap-Antwort für Unterkünfte.");
      return new Map(data.elements.filter(element => element.type === type).map(element => [`${prefix}/${element.id}`, element]));
    });
    batch.forEach(place => {
      const details = request.then(elements => {
        const element = elements.get(place.id);
        if (!element) throw new Error(`OpenStreetMap-Objekt ${place.id} fehlt.`);
        return TravelPlanner.stayMetadata(element.tags || {});
      }).catch(error => {
        stayDetailsCache.delete(place.id);
        throw error;
      });
      stayDetailsCache.set(place.id, details);
    });
  }
  const results = await Promise.allSettled(places.map(place => stayDetailsCache.get(place.id)));
  const failed = results.filter(result => result.status === "rejected");
  if (failed.length) console.error("Unterkunftsangaben konnten nicht geladen werden:", failed[0].reason);
  return {
    places: places.map((place, index) => results[index].status === "fulfilled"
      ? { ...place, ...results[index].value } : { ...place, detailsFailed: true }),
    failed: failed.length
  };
}

async function findStaysNearWater(places) {
  if (!places.length) return [];
  const searches = places.map(place => `(nwr["natural"~"^(water|coastline|bay)$"](around:1000,${place.lat},${place.lon});way["waterway"~"^(river|canal|stream)$"](around:1000,${place.lat},${place.lon}););out count;`).join("");
  const body = new URLSearchParams({ data: `[out:json][timeout:60];${searches}` });
  const data = await limitedLookup(() => getJson("https://ovp.dresel.systems/api/interpreter", {
    method: "POST", body, signal: AbortSignal.timeout(65000)
  }));
  return TravelPlanner.staysNearWater(places, data);
}

function stayRoadText(place, reference) {
  return [place.city, `${formattedDistance(place.roadDistance)} Straßenstrecke ${reference} · ca. ${formattedDuration(place.roadDuration)}`].filter(Boolean).join(" · ");
}

function nextRoadText(place, next, error, limit) {
  if (!next) return "Keine nächste Sehenswürdigkeit eingeplant.";
  if (error) return `Straßenstrecke zu ${next.name} konnte nicht berechnet werden.`;
  if (place.nextDistance === null) return `Keine Straßenroute von dieser Unterkunft zu ${next.name} gefunden.`;
  return `Von der Unterkunft zu ${next.name}: ${formattedDistance(place.nextDistance)} · ca. ${formattedDuration(place.nextDuration)}${place.nextDistance > limit * 1000 ? ` Achtung: überschreitet die Grenze von ${limit} km; das nächste Ziel bleibt eingeplant.` : ""}`;
}

async function staysToNextSight(current, sight, places, next) {
  if (!next || !places.length) return places;
  const cacheKey = `${TravelPlanner.sightKey(sight)}|${TravelPlanner.sightKey(next)}|${places.map(place => place.id).join("|")}`;
  if (!current.nextRoadCache.has(cacheKey)) {
    const request = limitedLookup(async () => {
      const points = [...places, next];
      const coordinates = points.map(point => `${point.lon},${point.lat}`).join(";");
      const sources = places.map((_, index) => index).join(";");
      const data = await getJson(`https://router.project-osrm.org/table/v1/driving/${coordinates}?sources=${sources}&destinations=${places.length}&annotations=distance,duration`);
      return TravelPlanner.roadToNextResults(places, data);
    }).catch(error => {
      current.nextRoadCache.delete(cacheKey);
      throw error;
    });
    current.nextRoadCache.set(cacheKey, request);
  }
  return current.nextRoadCache.get(cacheKey);
}

function appendStayDetails(card, place) {
  const coordinates = document.createElement("p");
  coordinates.className = "coordinates";
  coordinates.textContent = coordinatesText(place);
  const typeName = { N: "node", W: "way", R: "relation" }[place.id[0]];
  const osmUrl = `https://www.openstreetmap.org/${typeName}/${place.id.slice(2)}`;
  const details = document.createElement("p");
  const render = metadata => {
    if (!details.isConnected) return;
    details.replaceChildren();
    if (metadata.website) details.append(createLink("Website des Anbieters ↗", metadata.website));
    else details.textContent = "Keine Anbieterwebsite in OpenStreetMap hinterlegt.";
    if (metadata.image) details.append(document.createTextNode(" · "), createLink("Hinterlegtes Foto ansehen ↗", metadata.image));
    if (metadata.waterfront) {
      const water = document.createElement("p");
      water.textContent = "Wasserlage in OpenStreetMap angegeben; bitte selbst prüfen.";
      details.after(water);
    }
  };
  details.textContent = "Anbieterangaben werden geladen …";
  const query = new URLSearchParams({ api: "1", query: [place.name, place.city].filter(Boolean).join(", ") });
  card.append(coordinates, createLink("Auf OpenStreetMap ansehen ↗", osmUrl), details,
    createLink("Bilder und Bewertungen bei Google Maps suchen ↗", `https://www.google.com/maps/search/?${query}`));
  if (place.waterNearby !== undefined) {
    const water = document.createElement("p");
    water.textContent = place.waterNearby
      ? "Gewässer innerhalb von 1 km Luftlinie in OpenStreetMap gefunden; Zugang und Aussicht nicht geprüft."
      : "Kein Gewässer innerhalb von 1 km Luftlinie in den untersuchten Kartendaten gefunden.";
    card.append(water);
  }
  if (place.detailsFailed) details.textContent = "Anbieterangaben konnten nicht geladen werden.";
  else if ("website" in place) queueMicrotask(() => render(place));
  else loadStayDetails([place]).then(result => {
    if (result.failed) {
      if (details.isConnected) details.textContent = "Anbieterangaben konnten nicht geladen werden.";
    } else render(result.places[0]);
  }).catch(error => {
    console.error("Anbieterangaben konnten nicht geladen werden:", error);
    if (details.isConnected) details.textContent = "Anbieterangaben konnten nicht geladen werden.";
  });
}

function renderDestinationStays(current) {
  if (!destinationStays) return;
  const { result, limit } = destinationStays;
  const onlyWebsite = $("stay-website-only").checked;
  const places = result.places.filter(place => !onlyWebsite || place.website);
  const visible = places.slice(0, destinationStaysShown);
  $("stays-status").textContent = `${staySearchStatus(result, "vom Ziel", limit)}${onlyWebsite ? ` ${places.length} davon mit hinterlegter Anbieterwebsite; Plätze ohne Angabe oder mit fehlgeschlagener Prüfung sind ausgeblendet.` : ""}`;
  $("stays").replaceChildren();
  $("more-stays").hidden = visible.length >= places.length;
  visible.forEach(place => {
    const card = document.createElement("article");
    card.className = "stay-card";
    const title = document.createElement("h3");
    title.textContent = place.name;
    const city = document.createElement("p");
    city.textContent = stayRoadText(place, "vom Ziel");
    card.append(title, city);
    appendStayDetails(card, place);
    $("stays").append(card);
  });
}

async function loadStays(current, version) {
  const request = ++stayRequest;
  const type = $("stay-type").value;
  const status = $("stays-status");
  destinationStays = null;
  destinationStaysShown = 9;
  $("more-stays").hidden = true;
  $("stays").replaceChildren();
  status.className = "sub-status";
  if (type === "none") {
    status.textContent = "Keine Unterkunft ausgewählt.";
    return;
  }
  status.textContent = "Unterkünfte und Straßenrouten werden gesucht … Das kann über eine Minute dauern.";
  let result;
  try {
    result = await searchStays(current.destination, type, current.country.countryCode, current.limit);
  } catch (error) {
    if (version !== generation || request !== stayRequest) return;
    console.error("Unterkunftssuche oder Straßenberechnung fehlgeschlagen:", error);
    status.className = "sub-status error";
    status.textContent = error.message;
    return;
  }
  if (version !== generation || request !== stayRequest) return;
  destinationStays = { result, limit: current.limit };
  renderDestinationStays(current);
}

function createStayPanel(current, sight) {
  const key = TravelPlanner.sightKey(sight);
  const limit = sightLimit(current, sight);
  const panel = document.createElement("section");
  panel.className = "stage-stays";
  const heading = document.createElement("h4");
  heading.textContent = current.transport === "camper" ? "Stellplätze und Camping in der Nähe" : "Unterkunft in der Nähe";
  const description = document.createElement("p");
  description.textContent = `Bis ${limit} km Straßenstrecke von dieser Sehenswürdigkeit, mit geschätzter Fahrzeit. Zum nächsten Ziel bleibt eine längere Fahrt ab der Unterkunft mit Warnung eingeplant.`;
  panel.append(heading, description);
  const limitLabel = document.createElement("label");
  limitLabel.className = "field stage-stay-type";
  const limitText = document.createElement("span");
  limitText.textContent = "MAX. STRASSENSTRECKE AB DIESER SEHENSWÜRDIGKEIT";
  const limitSelect = document.createElement("select");
  [["default", `Standard: ${current.limit} km`], ["50", "Bis 50 km"], ["100", "Bis 100 km"], ["150", "Bis 150 km"], ["variable", "Variabel"]].forEach(([value, name]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = name;
    limitSelect.append(option);
  });
  limitSelect.value = !current.sightLimits.has(key) ? "default" : [50, 100, 150].includes(limit) ? String(limit) : "variable";
  limitSelect.disabled = current.routing;
  const customLabel = document.createElement("label");
  customLabel.className = "field stage-stay-type";
  customLabel.hidden = limitSelect.value !== "variable";
  const customText = document.createElement("span");
  customText.textContent = "EIGENE STRASSENSTRECKE IN KM";
  const customInput = document.createElement("input");
  customInput.type = "number";
  customInput.min = "1";
  customInput.step = "1";
  customInput.required = true;
  customInput.value = limit;
  customInput.disabled = current.routing;
  customInput.addEventListener("input", () => customInput.setCustomValidity(""));
  customInput.addEventListener("change", () => {
    const value = customDistance(customInput);
    if (value !== null) changeSightLimit(current, sight, value);
  });
  customLabel.append(customText, customInput);
  limitSelect.addEventListener("change", () => {
    customLabel.hidden = limitSelect.value !== "variable";
    if (limitSelect.value === "variable") {
      customInput.value = limit;
      customInput.focus();
    } else changeSightLimit(current, sight, limitSelect.value === "default" ? null : Number(limitSelect.value));
  });
  limitLabel.append(limitText, limitSelect);
  panel.append(limitLabel, customLabel);
  const chosen = current.activeOvernights.get(key);
  if (chosen) {
    const selected = document.createElement("div");
    selected.className = "selected-stay";
    const selectedName = document.createElement("strong");
    selectedName.textContent = `Ausgewählt: ${chosen.name}`;
    selected.append(selectedName);
    appendStayDetails(selected, chosen);
    const nightsLabel = document.createElement("label");
    nightsLabel.className = "field stage-stay-type";
    const nightsText = document.createElement("span");
    nightsText.textContent = "ANZAHL DER NÄCHTE";
    const nightsInput = document.createElement("input");
    nightsInput.type = "number";
    nightsInput.min = "1";
    nightsInput.max = "365";
    nightsInput.step = "1";
    nightsInput.required = true;
    nightsInput.value = chosen.nights ?? 1;
    nightsInput.disabled = current.routing;
    nightsInput.addEventListener("change", () => changeStayNights(current, sight, nightsInput));
    nightsLabel.append(nightsText, nightsInput);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "filter";
    remove.textContent = "Unterkunft entfernen";
    remove.disabled = current.routing;
    remove.addEventListener("click", () => changeOvernight(current, sight, null));
    selected.append(nightsLabel, remove);
    panel.append(selected);
  }
  if (!chosen && current.overnights.has(key)) {
    const saved = document.createElement("p");
    saved.className = "sub-status";
    saved.textContent = `Gespeicherte Unterkunft „${current.overnights.get(key).name}“ liegt außerhalb der Grenze oder ist nicht erreichbar und wird nicht eingeplant.`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "filter";
    remove.textContent = "Gespeicherte Unterkunft entfernen";
    remove.disabled = current.routing;
    remove.addEventListener("click", () => changeOvernight(current, sight, null));
    panel.append(saved, remove);
  }
  if (current.stayError?.key === key) {
    const message = document.createElement("p");
    message.className = "sub-status error";
    message.textContent = current.stayError.message;
    panel.append(message);
  }
  const typeLabel = document.createElement("label");
  typeLabel.className = "field stage-stay-type";
  const labelText = document.createElement("span");
  labelText.textContent = "ART DER UNTERKUNFT";
  const type = document.createElement("select");
  const choices = current.transport === "camper"
    ? [["camping", "Camping- und Wohnmobilstellplätze"]]
    : ["train", "plane"].includes(current.transport)
      ? [["hotel", "Hotels und Pensionen/Gästehäuser"]]
      : [["hotel", "Hotels und Pensionen/Gästehäuser"], ["apartment", "Ferienwohnungen und Ferienhäuser"]];
  choices.forEach(([value, name]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = name;
    type.append(option);
  });
  const savedType = current.stayTypes.get(key);
  type.value = choices.some(([value]) => value === savedType) ? savedType : choices[0][0];
  type.disabled = current.routing;
  typeLabel.append(labelText, type);
  const status = document.createElement("p");
  status.className = "sub-status";
  status.setAttribute("aria-live", "polite");
  const list = document.createElement("div");
  list.className = "stay-grid";
  const websiteLabel = document.createElement("label");
  websiteLabel.className = "choose";
  const websiteOnly = document.createElement("input");
  websiteOnly.type = "checkbox";
  const filterKey = () => `${key}|${type.value}`;
  const restoreWebsiteFilter = () => {
    websiteOnly.checked = current.stayWebsiteFilters.get(filterKey()) ?? (type.value === "camping");
  };
  restoreWebsiteFilter();
  websiteLabel.append(websiteOnly, document.createTextNode("Nur Unterkünfte mit Anbieterwebsite"));
  const more = document.createElement("button");
  more.type = "button";
  more.className = "filter";
  more.textContent = "Weitere Unterkünfte anzeigen";
  more.hidden = true;
  const waterSearch = document.createElement("button");
  waterSearch.type = "button";
  waterSearch.className = "filter";
  waterSearch.textContent = "Wassernähe prüfen (1 km Luftlinie)";
  const waterStatus = document.createElement("p");
  waterStatus.className = "sub-status";
  waterStatus.setAttribute("aria-live", "polite");
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "filter";
  retry.textContent = "Suche erneut ausführen";
  retry.disabled = current.routing;
  let request = 0;
  let shown = 9;
  let loaded = null;
  const renderPlaces = () => {
    if (!loaded) return;
    const { result, places, next, nextError } = loaded;
    const filtered = places.filter(place => !websiteOnly.checked || place.website);
    const visible = filtered.slice(0, shown);
    list.replaceChildren();
    more.hidden = visible.length >= filtered.length;
    status.textContent = `${staySearchStatus(result, "von der Sehenswürdigkeit", limit)}${websiteOnly.checked ? ` ${filtered.length} davon mit hinterlegter Anbieterwebsite; Plätze ohne Angabe oder mit fehlgeschlagener Prüfung sind ausgeblendet.` : ""}${nextError ? " Strecken zur nächsten Sehenswürdigkeit konnten nicht berechnet werden." : ""}`;
    if (current.mapStays?.key === key) {
      current.mapStays = { key, sight, next, nextError, limit, places: visible };
      renderStayMarkers(current, true);
    }
    visible.forEach(place => {
      const card = document.createElement("article");
      card.className = "stay-card";
      const title = document.createElement("h3");
      title.textContent = place.name;
      const distance = document.createElement("p");
      distance.textContent = stayRoadText(place, "von der Sehenswürdigkeit");
      const nextDistance = document.createElement("p");
      nextDistance.textContent = nextRoadText(place, next, nextError, limit);
      card.append(title, distance, nextDistance);
      appendStayDetails(card, place);
      const choose = document.createElement("button");
      choose.type = "button";
      choose.className = "filter";
      const active = current.activeOvernights.get(key)?.id === place.id;
      choose.textContent = active ? "Ausgewählt" : "Hier übernachten";
      if (active) choose.dataset.selected = "true";
      choose.disabled = active || current.routing;
      choose.addEventListener("click", () => changeOvernight(current, sight, place));
      card.append(choose);
      list.append(card);
    });
  };
  const load = async (refresh = false) => {
    const typeValue = type.value;
    const cacheKey = `${key}|${typeValue}|${limit}`;
    const version = ++request;
    loaded = null;
    shown = 9;
    more.hidden = true;
    waterStatus.textContent = "";
    waterSearch.disabled = true;
    list.replaceChildren();
    status.className = "sub-status";
    status.textContent = "Unterkünfte und Straßenrouten werden gesucht …";
    if (refresh) current.stayCache.delete(cacheKey);
    if (!current.stayCache.has(cacheKey)) {
      const promise = searchStays(sight, typeValue, current.country.countryCode, limit).catch(error => {
        current.stayCache.delete(cacheKey);
        throw error;
      });
      current.stayCache.set(cacheKey, promise);
    }
    try {
      const result = await current.stayCache.get(cacheKey);
      if (request !== version || !panel.isConnected || trip !== current) return;
      const next = nextSight(current, sight);
      let places = result.places;
      let nextError = false;
      try {
        places = await staysToNextSight(current, sight, places, next);
      } catch (error) {
        console.error("Straßenstrecke zur nächsten Sehenswürdigkeit fehlgeschlagen:", error);
        nextError = true;
      }
      if (request !== version || !panel.isConnected || trip !== current) return;
      loaded = { result, places, next, nextError };
      waterSearch.disabled = !places.length;
      renderPlaces();
    } catch (error) {
      if (request !== version || !panel.isConnected || trip !== current) return;
      console.error("Unterkunftssuche fehlgeschlagen:", error);
      status.className = "sub-status error";
      status.textContent = error.message;
    }
  };
  type.addEventListener("change", () => {
    current.stayTypes.set(key, type.value);
    restoreWebsiteFilter();
    load();
  });
  websiteOnly.addEventListener("change", () => {
    current.stayWebsiteFilters.set(filterKey(), websiteOnly.checked);
    shown = 9;
    renderPlaces();
  });
  more.addEventListener("click", () => {
    shown += 9;
    renderPlaces();
  });
  waterSearch.addEventListener("click", async () => {
    if (!loaded || waterSearch.disabled) return;
    const version = request;
    const currentLoaded = loaded;
    waterSearch.disabled = true;
    waterStatus.className = "sub-status";
    waterStatus.textContent = "Wassernähe in OpenStreetMap wird geprüft …";
    try {
      const places = await findStaysNearWater(currentLoaded.places);
      if (request !== version || loaded !== currentLoaded || !panel.isConnected || trip !== current) return;
      loaded.places = places;
      shown = 9;
      renderPlaces();
      waterStatus.textContent = "Plätze mit Gewässern im Umkreis von 1 km Luftlinie stehen zuerst. Die Kartendaten können unvollständig sein; Zugang und Aussicht sind nicht geprüft.";
    } catch (error) {
      if (request !== version || loaded !== currentLoaded || !panel.isConnected || trip !== current) return;
      console.error("Wassernähe konnte nicht geprüft werden:", error);
      waterStatus.className = "sub-status error";
      waterStatus.textContent = `Wassernähe konnte nicht geprüft werden: ${error.message}`;
    } finally {
      if (request === version && loaded === currentLoaded && panel.isConnected && trip === current) waterSearch.disabled = false;
    }
  });
  retry.addEventListener("click", () => load(true));
  panel.append(typeLabel, websiteLabel, status, retry, waterSearch, waterStatus, list, more);
  return { element: panel, load };
}

async function changeOvernight(current, sight, stay) {
  if (current.routing || trip !== current) return;
  const key = TravelPlanner.sightKey(sight);
  const previous = current.overnights;
  current.overnights = new Map(previous);
  if (stay) current.overnights.set(key, { ...stay, nights: previous.get(key)?.nights ?? 1 });
  else current.overnights.delete(key);
  current.stayError = null;
  current.routing = true;
  submit.disabled = true;
  swedenSubmit.disabled = true;
  setRouteControlsDisabled(true);
  statusMessage.className = "status";
  statusMessage.textContent = "Die Route über die Unterkunft wird berechnet …";
  try {
    await applyPlan(current, current.planned, current.limit);
    renderRoute(current);
    statusMessage.textContent = "Die Route über die Unterkunft wurde aktualisiert.";
    loadSights(current, generation);
  } catch (error) {
    current.overnights = previous;
    current.stayError = { key, message: `Die Route konnte nicht aktualisiert werden: ${error.message}. Die vorherige Unterkunft bleibt ausgewählt.` };
    statusMessage.className = "status error";
    statusMessage.textContent = current.stayError.message;
    renderRoute(current);
  } finally {
    current.routing = false;
    setRouteControlsDisabled(false);
    renderRoadAlternatives(current);
    submit.disabled = current.loading;
    swedenSubmit.disabled = current.loading;
  }
}

function changeStayNights(current, sight, input) {
  if (current.routing || trip !== current || !input.reportValidity()) return;
  const nights = input.valueAsNumber;
  if (!Number.isInteger(nights)) {
    input.setCustomValidity("Bitte eine ganze Anzahl an Nächten eingeben.");
    input.reportValidity();
    return;
  }
  const key = TravelPlanner.sightKey(sight);
  const stay = current.overnights.get(key);
  if (!stay || !current.activeOvernights.has(key)) {
    statusMessage.className = "status error";
    statusMessage.textContent = "Die Unterkunft ist nicht mehr eingeplant. Bitte erneut auswählen.";
    return;
  }
  const updated = { ...stay, nights };
  current.overnights.set(key, updated);
  current.activeOvernights.set(key, updated);
  renderRoute(current);
  statusMessage.className = "status";
  statusMessage.textContent = `Der Aufenthalt wurde auf ${nights} ${nights === 1 ? "Nacht" : "Nächte"} geändert. Die folgenden Tage wurden angepasst.`;
}

function changeStageDay(current, stages, index, input) {
  if (current.routing || trip !== current || !input.reportValidity()) return;
  try {
    const updated = TravelPlanner.moveStageDay(stages, current.activeOvernights, current.dayGaps,
      index, input.valueAsNumber, current.roundTrip ? 2 : 1);
    current.dayGaps = updated.dayGaps;
    current.activeOvernights = updated.overnights;
    for (const [key, stay] of updated.overnights) current.overnights.set(key, stay);
    renderRoute(current);
    statusMessage.className = "status";
    statusMessage.textContent = "Der Tag und alle folgenden Etappen wurden angepasst. Eine vorherige Unterkunft bleibt erhalten.";
  } catch (error) {
    input.value = stages[index].day;
    statusMessage.className = "status error";
    statusMessage.textContent = `Der Tag konnte nicht geändert werden: ${error.message}`;
  }
}

function tripFormValues() {
  return {
    start: $("start").value, destination: $("destination").value, arrival: $("arrival").value,
    ferry: $("sweden-ferry").value, tour: $("sweden-tour").value,
    interests: [...document.querySelectorAll('input[name="tour-interest"]:checked')].map(input => input.value),
    periodStrategy: $("period-strategy").value
  };
}

function tripDocument(current) {
  const data = TripFile.snapshot(current, tripFormValues());
  TripFile.restore(data);
  const doc = document.implementation.createHTMLDocument("Mein Reiseplan");
  doc.documentElement.lang = "de";
  const charset = doc.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  doc.head.prepend(charset);
  const style = doc.createElement("style");
  style.textContent = "body{font:15px/1.5 system-ui,sans-serif;color:#273d50;max-width:900px;margin:2em auto;padding:0 1.5em}h1,h2,h3{color:#315d77}article{border:1px solid #dfe8eb;padding:1em;margin:1em 0;break-inside:avoid}p{margin:.4em 0}a{color:#315d77;overflow-wrap:anywhere}.note{color:#526e80}@media print{body{margin:0;max-width:none}a{color:inherit}}";
  doc.head.append(style);
  const append = (parent, tag, text) => {
    const element = doc.createElement(tag);
    element.textContent = text;
    parent.append(element);
    return element;
  };
  const addLink = (parent, label, address) => {
    const safe = TravelPlanner.safeWebsite(address);
    if (!safe) return;
    const link = append(parent, "a", label);
    link.href = safe;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  };
  append(doc.body, "h1", "Mein Reiseplan");
  append(doc.body, "p", `${current.start.name} → ${current.roundTrip ? `${current.tourName} → ` : ""}${current.destination.name} · ${labels[current.transport]}`);
  append(doc.body, "p", `${formatDate(current.departure)} – ${formatDate(TravelPlanner.addDays(current.departure, current.days))} · ${current.days} Reisetage · Standard: ${current.limit} km`);
  append(doc.body, "p", `${formattedDistance(current.route.distance)} · ca. ${formattedDuration(current.route.duration)} Fahrt ohne zusätzliche Pausen`);
  if (current.roundTrip) {
    append(doc.body, "p", `Anreise: ${current.start.routeName}. Fährüberfahrten und Anreise zum Hafen sind nicht in Strecke und Zeit enthalten.`);
    addLink(doc.body, "Fährverbindung prüfen", current.start.url);
  } else if (current.transport === "train" || current.transport === "plane") {
    append(doc.body, "p", `Anreise als ${current.transport === "train" ? "Zug" : "Flug"} geschätzt; Rundreise ab und zurück am angegebenen Ankunftsort. Weiterreise vor Ort: ${current.localTransport === "car" ? "Auto / Mietwagen" : "Zugschätzung"}. Keine Buchung.`);
  }
  append(doc.body, "h2", "Tagesetappen");
  const groups = current.roundTrip && !current.selected.length ? [] : TravelPlanner.groupLegs(current.route);
  const { stages, totalDays } = TravelPlanner.scheduleLegs(groups, current.activeOvernights, current.roundTrip ? 2 : 1, current.dayGaps);
  const dayRange = (first, last) => first === last ? `Tag ${first}` : `Tag ${first}–${last}`;
  const dayTotals = new Map();
  stages.forEach(stage => {
    const total = dayTotals.get(stage.day) || { distance: 0, duration: 0 };
    total.distance += stage.distance;
    total.duration += stage.duration;
    dayTotals.set(stage.day, total);
  });
  if (totalDays > current.days) append(doc.body, "p", `Achtung: Die Route umfasst ${totalDays} Tage und überschreitet den gewählten Reisezeitraum.`);
  if (!stages.length) append(doc.body, "p", "Keine Sehenswürdigkeit eingeplant.");
  let previous = null;
  for (const [stageIndex, stage] of stages.entries()) {
    const firstDay = current.roundTrip ? 2 : 1;
    if (!previous && stage.day > firstDay) {
      append(doc.body, "p", `${dayRange(firstDay, stage.day - 1)}: Frei; keine Unterkunft eingeplant.`);
    } else if (previous && stage.day > previous.day + 1) {
      const lastStayDay = previous.stay ? Math.min(stage.day - 1, previous.day + previous.nights - 1) : previous.day;
      if (previous.stay && lastStayDay > previous.day) append(doc.body, "p", `${dayRange(previous.day + 1, lastStayDay)}: Aufenthalt bei ${previous.stay.name}.`);
      if (lastStayDay + 1 <= stage.day - 1) append(doc.body, "p", `${dayRange(lastStayDay + 1, stage.day - 1)}: Frei; keine Unterkunft eingeplant.`);
    }
    if (!previous || previous.day !== stage.day) {
      const total = dayTotals.get(stage.day);
      append(doc.body, "h3", `Tag ${stage.day} · ${formatDate(TravelPlanner.addDays(current.departure, stage.day))} · ${formattedDistance(total.distance)} · ca. ${formattedDuration(total.duration)} Fahrt`);
    }
    const article = doc.createElement("article");
    doc.body.append(article);
    append(article, "p", `${stage.start.name} → ${stage.sight.name}${stage.stay ? ` → ${stage.stay.name}` : ""}`);
    append(article, "p", `${formattedDistance(stage.distance)} · ca. ${formattedDuration(stage.duration)} Fahrt`);
    append(article, "p", `Koordinaten: ${coordinatesText(stage.sight)}`);
    addLink(article, "Sehenswürdigkeit auf OpenStreetMap", stage.sight.url);
    if (current.localRoundTrip && current.localTransport === "train" && stageIndex > 0) {
      addLink(article, "Zugverbindung für diese Teilstrecke prüfen", transitSearchUrl(stage.start, stage.sight));
      if (stage.stay) addLink(article, "Zugverbindung zur Unterkunft prüfen", transitSearchUrl(stage.sight, stage.stay));
    }
    if (current.localRoundTrip && stageIndex === stages.length - 1 &&
        stage.sight.lat === current.destination.lat && stage.sight.lon === current.destination.lon) {
      append(article, "p", "Die Rundreise führt zurück zum Ankunftsort der Anreise.");
    }
    if (stage.stay) {
      append(article, "p", `Unterkunft: ${stage.stay.name} · ${stage.nights} ${stage.nights === 1 ? "Nacht" : "Nächte"} · ${coordinatesText(stage.stay)}`);
      addLink(article, "Website der Unterkunft", stage.stay.website);
      if (/^[NWR]\/[1-9]\d*$/.test(stage.stay.id || "")) {
        const type = { N: "node", W: "way", R: "relation" }[stage.stay.id[0]];
        append(article, "span", " ");
        addLink(article, "Unterkunft auf OpenStreetMap", `https://www.openstreetmap.org/${type}/${stage.stay.id.slice(2)}`);
      }
    }
    stage.legs.flatMap(leg => (leg.steps || []).filter(step => step.mode === "ferry")).forEach(step => {
      append(article, "p", `Mögliche Fähre: ${step.name || "Fährverbindung"} · ${formattedDistance(step.distance || 0)} · ca. ${formattedDuration(step.duration || 0)} laut Routing, kein Fahrplan.`);
    });
    const stageLimit = stage.start.stayFor ? (current.sightLimits.get(stage.start.stayFor) ?? current.limit) : null;
    if (stageLimit !== null && stage.legs[0].distance > stageLimit * 1000) {
      append(article, "p", `Achtung: Fahrt ab Unterkunft überschreitet die Grenze von ${stageLimit} km; das Ziel bleibt eingeplant.`);
    }
    previous = stage;
  }
  if (previous?.stay && previous.nights > 1) append(doc.body, "p", `${dayRange(previous.day + 1, previous.day + previous.nights - 1)}: Aufenthalt bei ${previous.stay.name}.`);
  const freeFrom = previous ? previous.day + Math.max(1, previous.nights) : current.roundTrip ? 2 : 1;
  if (freeFrom <= current.days) append(doc.body, "p", `${dayRange(freeFrom, current.days)}: Frei; keine weiteren Aktivitäten eingeplant.`);
  const selected = new Set(current.selected.map(TravelPlanner.sightKey));
  const inactive = current.planned.filter(sight => !selected.has(TravelPlanner.sightKey(sight)));
  if (inactive.length) {
    append(doc.body, "h2", "Gespeicherte, nicht eingeplante Ziele");
    inactive.forEach(sight => {
      const key = TravelPlanner.sightKey(sight);
      const stay = current.overnights.get(key);
      append(doc.body, "p", `${sight.name} · ${current.skippedSights.has(key) ? "übersprungen" : "durch Entfernung oder fehlende Route ausgeblendet"}${stay ? ` · gespeicherte Unterkunft: ${stay.name}` : ""}`);
    });
  }
  const note = append(doc.body, "p", "Kartengrafik, Live-Verfügbarkeit, Preise und Fahrpläne sind nicht enthalten. Straßenzeiten sind Schätzungen; Fahrzeugbedingungen und Öffnungszeiten bitte selbst prüfen.");
  note.className = "note";
  const script = doc.createElement("script");
  script.type = "application/json";
  script.id = "reiseatelier-data";
  script.textContent = TripFile.embeddedData(data);
  doc.body.append(script);
  const html = `<!doctype html>\n${doc.documentElement.outerHTML}`;
  if (new Blob([html]).size > TripFile.maxFileSize) throw new Error("Die Reise ist für den HTML-Export zu groß (höchstens 25 MB).");
  return html;
}

function restoreForm(current, values) {
  $("start").value = values.start;
  $("destination").value = values.destination;
  $("arrival").value = values.arrival;
  $("departure").value = current.departure;
  $("days").value = current.days;
  $("period-strategy").value = values.periodStrategy ?? "preserve";
  const transport = document.querySelector(`input[name="transport"][value="${current.transport}"]`);
  transport.checked = true;
  transport.dispatchEvent(new Event("change", { bubbles: true }));
  const local = document.querySelector(`input[name="local-transport"][value="${current.localTransport}"]`);
  if (local) local.checked = true;
  else document.querySelectorAll('input[name="local-transport"]').forEach(input => { input.checked = false; });
  $("sweden-ferry").value = values.ferry;
  $("sweden-tour").value = values.tour;
  document.querySelectorAll('input[name="tour-interest"]').forEach(input => { input.checked = values.interests.includes(input.value); });
  const preset = [50, 100, 150].includes(current.limit);
  $("distance-limit").value = preset ? String(current.limit) : "variable";
  $("custom-distance-field").hidden = preset;
  $("custom-distance-limit").disabled = preset;
  $("custom-distance-limit").value = current.limit;
  $("custom-distance-limit").setCustomValidity("");
}

function initializedTrip(saved) {
  return {
    ...saved, sights: [], sightsShown: 60, interest: "all", loading: false, routing: false,
    sightRequest: 0, stayCache: new Map(), nextRoadCache: new Map(), expandedSights: new Set(), mapStays: null,
    imageCache: new Map(), wikipediaCache: new Map(), imageObservers: [], sightObservers: [], ferryCache: new Map(),
    stayError: null, roadAlternatives: null, alternativeMessage: "", altSearching: false
  };
}

$("export-trip").addEventListener("click", () => {
  if (!trip || trip.routing || trip.altSearching) return;
  try {
    const html = tripDocument(trip);
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `reiseplan-${trip.departure}.html`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    statusMessage.className = "status";
    statusMessage.textContent = "Der HTML-Download wurde gestartet. Die Datei enthält deine Planung und kann wieder importiert werden.";
  } catch (error) {
    console.error("HTML-Export fehlgeschlagen:", error);
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Reise konnte nicht exportiert werden: ${error.message}`;
  }
});

$("print-trip").addEventListener("click", () => {
  if (!trip || trip.routing || trip.altSearching) return;
  try {
    const html = tripDocument(trip);
    const printWindow = window.open("", "_blank");
    if (!printWindow) throw new Error("Das Druckfenster wurde blockiert. Bitte Pop-ups für die App erlauben.");
    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();
    printWindow.focus();
    printWindow.print();
    statusMessage.className = "status";
    statusMessage.textContent = "Im Druckdialog kannst du „Als PDF speichern“ wählen.";
  } catch (error) {
    console.error("PDF-Druckansicht fehlgeschlagen:", error);
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Druckansicht konnte nicht geöffnet werden: ${error.message}`;
  }
});

$("import-trip").addEventListener("click", () => {
  if (submit.disabled || swedenSubmit.disabled || trip?.routing || trip?.altSearching) {
    statusMessage.className = "status error";
    statusMessage.textContent = "Bitte warte, bis die laufende Berechnung abgeschlossen ist.";
    return;
  }
  $("import-trip-file").click();
});

$("import-trip-file").addEventListener("change", async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  const previous = trip;
  try {
    if (file.size > TripFile.maxFileSize) throw new Error("Die HTML-Datei ist größer als 25 MB.");
    const saved = TripFile.parseHtml(await file.text());
    if (trip !== previous || submit.disabled || swedenSubmit.disabled || trip?.routing || trip?.altSearching) {
      throw new Error("Die Planung wurde während des Imports verändert. Bitte erneut versuchen.");
    }
    const candidate = initializedTrip(saved.trip);
    TravelPlanner.scheduleLegs(candidate.roundTrip && !candidate.selected.length ? [] : TravelPlanner.groupLegs(candidate.route),
      candidate.activeOvernights, candidate.roundTrip ? 2 : 1, candidate.dayGaps);
    if (!window.L) throw new Error("Die Kartenbibliothek ist nicht verfügbar. Bitte Internetverbindung prüfen und erneut versuchen.");
    if (previous && !window.confirm("Die aktuelle Planung wird durch die importierte Reise ersetzt. Fortfahren?")) return;
    const previousForm = previous ? tripFormValues() : null;
    const version = ++generation;
    stayRequest++;
    destinationStays = null;
    trip = candidate;
    try {
      restoreForm(candidate, saved.form);
      $("sight-search").value = "";
      $("tour-selection-status").textContent = "";
      document.querySelectorAll(".filter[data-interest]").forEach(button => {
        const active = button.dataset.interest === "all";
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
      });
      $("discovery").hidden = false;
      $("stays-section").hidden = Boolean(candidate.roundTrip);
      results.hidden = false;
      renderRoute(candidate);
    } catch (error) {
      trip = previous;
      if (previous) {
        restoreForm(previous, previousForm);
        $("stays-section").hidden = Boolean(previous.roundTrip);
        renderRoute(previous);
      } else results.hidden = true;
      throw error;
    }
    if (previous) {
      previous.imageObservers.forEach(observer => observer.disconnect());
      previous.sightObservers.forEach(observer => observer.disconnect());
    }
    statusMessage.className = "status";
    statusMessage.textContent = "Reise importiert. Die gespeicherte Route wird angezeigt; bei Änderungen werden Straßenstrecken erneut online berechnet.";
    loadSights(candidate, version);
    if (!candidate.roundTrip) loadStays(candidate, version);
    results.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    console.error("Reiseimport fehlgeschlagen:", error);
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Reise konnte nicht importiert werden: ${error.message} Die bisherige Planung bleibt bestehen.`;
  }
});

async function changeSightLimit(current, sight, limit) {
  if (current.routing || trip !== current) return;
  const key = TravelPlanner.sightKey(sight);
  const previous = current.sightLimits;
  current.sightLimits = new Map(previous);
  if (limit === null) current.sightLimits.delete(key);
  else current.sightLimits.set(key, limit);
  current.routing = true;
  submit.disabled = true;
  swedenSubmit.disabled = true;
  setRouteControlsDisabled(true);
  statusMessage.className = "status";
  statusMessage.textContent = `Die Entfernungen ab ${sight.name} werden neu berechnet …`;
  try {
    await applyPlan(current, current.planned, current.limit);
    renderRoute(current);
    statusMessage.textContent = `Die Entfernungsgrenze ab ${sight.name} wurde aktualisiert.`;
    loadSights(current, generation);
  } catch (error) {
    current.sightLimits = previous;
    console.error("Entfernungsgrenze der Sehenswürdigkeit fehlgeschlagen:", error);
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Entfernungsgrenze konnte nicht geändert werden: ${error.message}. Die bisherige Route bleibt bestehen.`;
    renderRoute(current);
  } finally {
    current.routing = false;
    setRouteControlsDisabled(false);
    renderRoadAlternatives(current);
    submit.disabled = current.loading;
    swedenSubmit.disabled = current.loading;
  }
}

function changeTravelPeriod(field, redistributeNow = false) {
  const current = trip;
  if (!current) return;
  if (current.routing) {
    field.value = field.id === "days" ? current.days : current.departure;
    statusMessage.className = "status error";
    statusMessage.textContent = "Bitte warte, bis die laufende Routenberechnung abgeschlossen ist.";
    return;
  }
  if (!field.reportValidity()) return;
  const departure = field.id === "departure" ? field.value : current.departure;
  const days = field.id === "days" ? field.valueAsNumber : current.days;
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    statusMessage.className = "status error";
    statusMessage.textContent = "Bitte eine Reisedauer von 1 bis 365 ganzen Tagen eingeben.";
    return;
  }
  if (departure === current.departure && days === current.days && !redistributeNow) return;
  const previous = { departure: current.departure, days: current.days, dayGaps: current.dayGaps };
  try {
    TravelPlanner.addDays(departure, days);
    let adjustment = null;
    if (redistributeNow || (days !== current.days && $("period-strategy").value === "redistribute")) {
      const groups = current.roundTrip && !current.selected.length ? [] : TravelPlanner.groupLegs(current.route);
      adjustment = TravelPlanner.redistributeStageDays(groups, current.activeOvernights, current.dayGaps,
        days, current.roundTrip ? 2 : 1);
      if (adjustment.fits) current.dayGaps = adjustment.dayGaps;
    }
    current.departure = departure;
    current.days = days;
    renderRoute(current);
    const groups = current.roundTrip && !current.selected.length ? [] : TravelPlanner.groupLegs(current.route);
    const { totalDays } = TravelPlanner.scheduleLegs(groups, current.activeOvernights,
      current.roundTrip ? 2 : 1, current.dayGaps);
    statusMessage.className = (adjustment && !adjustment.fits) || totalDays > days ? "status error" : "status";
    const periodChanged = departure !== previous.departure || days !== previous.days;
    statusMessage.textContent = adjustment && !adjustment.fits
      ? `${periodChanged ? "Der Reisezeitraum wurde geändert. " : ""}Mit den gewählten Aufenthalten sind mindestens ${adjustment.minimumDays} Tage nötig; die bisherigen Etappen und Übernachtungen bleiben unverändert.`
      : adjustment
        ? `${periodChanged ? "Der Reisezeitraum wurde geändert und die Etappen wurden" : "Die Etappen wurden"} neu verteilt. Sehenswürdigkeiten und Aufenthaltsnächte bleiben erhalten.`
        : `Der Reisezeitraum wurde geändert. Die bisherigen Etappen und Übernachtungen bleiben erhalten.${totalDays > days ? ` Die Route benötigt ${totalDays} Tage und überschreitet den gewählten Zeitraum.` : ""}`;
  } catch (error) {
    current.departure = previous.departure;
    current.days = previous.days;
    current.dayGaps = previous.dayGaps;
    field.value = field.id === "days" ? previous.days : previous.departure;
    console.error("Reisezeitraum konnte nicht geändert werden:", error);
    statusMessage.className = "status error";
    statusMessage.textContent = `Der Reisezeitraum konnte nicht geändert werden: ${error.message} Die bisherige Planung bleibt bestehen.`;
    renderRoute(current);
  }
}

$("departure").addEventListener("change", event => changeTravelPeriod(event.target));
$("days").addEventListener("change", event => changeTravelPeriod(event.target));
$("redistribute-now").addEventListener("click", () => changeTravelPeriod($("days"), true));

function updateSwedenRoundTripForm() {
  const transport = form.elements.transport.value;
  const startsAtArrival = ["train", "plane"].includes(transport);
  $("sweden-ferry-field").hidden = startsAtArrival;
  $("sweden-roundtrip-eyebrow").textContent = startsAtArrival
    ? "RUNDREISE IN SCHWEDEN AB ANKUNFTSORT" : "RUNDREISE IN SCHWEDEN";
  $("sweden-roundtrip-title").textContent = startsAtArrival
    ? `Schweden entdecken ab ${$("arrival").value.trim() || $("destination").value.trim() || "deinem Ort im Zielland"}`
    : "Schweden entdecken ab Göteborg";
  $("sweden-roundtrip-description").textContent = startsAtArrival
    ? "Der Rundreisevorschlag startet und endet am eingegebenen Ort. Ein konkreter Bahnhof oder Flughafen ist nicht erforderlich; wenn das optionale Feld leer bleibt, wird der Zielort oben verwendet."
    : "Wähle eine Rundreise und deine Interessen. Ziele über der gewählten Entfernung können ausgeblendet werden; längere Fahrten ab einer Unterkunft bleiben mit Warnung eingeplant.";
  $("sweden-roundtrip-note").textContent = startsAtArrival
    ? "Die passende schwedische Region wird anhand des eingegebenen Ortes gewählt. Die Rückreise nach Deutschland ist nicht enthalten."
    : "Ein neuer Rundreisevorschlag ersetzt die bisherige Planung. Prüfe das Abreisedatum und wähle Auto oder Wohnmobil. Die Anreise nach Frederikshavn ist nicht berechnet.";
}

form.addEventListener("change", event => {
  if (event.target.name === "transport") {
    const hasArrival = event.target.value === "plane" || event.target.value === "train";
    $("stay-type").value = event.target.value === "camper" ? "camping" : "hotel";
    $("stay-website-only").checked = event.target.value === "camper";
    [...$("stay-type").options].forEach(option => {
      option.hidden = hasArrival && ["apartment", "none"].includes(option.value);
    });
    $("arrival-field").hidden = !hasArrival;
    $("arrival").required = false;
    $("arrival-label").textContent = event.target.value === "plane" ? "ZIELORT ODER ZIELFLUGHAFEN" : "ZIELORT ODER ZIELBAHNHOF";
    $("arrival").placeholder = event.target.value === "plane" ? "Ort oder Flughafen" : "Ort oder Bahnhof";
    $("local-question").hidden = !hasArrival;
    document.querySelectorAll('input[name="local-transport"]').forEach(input => { input.required = hasArrival; });
    updateSwedenRoundTripForm();
  }
});

$("arrival").addEventListener("input", updateSwedenRoundTripForm);
$("destination").addEventListener("input", updateSwedenRoundTripForm);

document.querySelectorAll(".filter").forEach(button => button.addEventListener("click", () => {
  if (!button.dataset.interest) return;
  if (!trip) return;
  trip.interest = button.dataset.interest;
  trip.sightsShown = 60;
  document.querySelectorAll(".filter[data-interest]").forEach(item => {
    const active = item === button;
    item.classList.toggle("active", active);
    item.setAttribute("aria-pressed", String(active));
  });
  renderSights(trip);
}));

$("more-sights").addEventListener("click", () => {
  if (!trip) return;
  trip.sightsShown += 60;
  renderSights(trip);
});

$("retry-sights").addEventListener("click", () => {
  if (trip && !trip.routing) loadSights(trip, generation);
});

$("sight-search").addEventListener("input", () => {
  if (!trip) return;
  trip.sightsShown = 60;
  renderSights(trip);
});

$("stay-type").addEventListener("change", () => {
  $("stay-website-only").checked = $("stay-type").value === "camping";
  if (trip) loadStays(trip, generation);
});

$("stay-website-only").addEventListener("change", () => {
  destinationStaysShown = 9;
  if (trip) renderDestinationStays(trip);
});

$("more-stays").addEventListener("click", () => {
  destinationStaysShown += 9;
  if (trip) renderDestinationStays(trip);
});

async function changeDistanceLimit(limit) {
  const current = trip;
  if (!current || current.routing) return;
  if (limit === current.limit) return;
  current.routing = true;
  submit.disabled = true;
  swedenSubmit.disabled = true;
  setRouteControlsDisabled(true);
  statusMessage.className = "status";
  statusMessage.textContent = "Die Route und Entfernungsgrenze werden neu berechnet …";
  try {
    await applyPlan(current, current.planned, limit);
    renderRoute(current);
    statusMessage.textContent = `Die Route berücksichtigt jetzt bis ${limit} km Straßenstrecke.`;
    loadSights(current, generation);
    if (!current.roundTrip) loadStays(current, generation);
  } catch (error) {
    console.error("Entfernungsfilter fehlgeschlagen:", error);
    const preset = ["50", "100", "150"].includes(String(current.limit));
    $("distance-limit").value = preset ? String(current.limit) : "variable";
    $("custom-distance-field").hidden = preset;
    $("custom-distance-limit").value = current.limit;
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Entfernungsgrenze konnte nicht geändert werden: ${error.message}. Die vorherige Route bleibt bestehen.`;
  } finally {
    current.routing = false;
    setRouteControlsDisabled(false);
    renderRoadAlternatives(current);
    submit.disabled = current.loading;
    swedenSubmit.disabled = current.loading;
  }
}

$("distance-limit").addEventListener("change", event => {
  const custom = event.target.value === "variable";
  $("custom-distance-field").hidden = !custom;
  $("custom-distance-limit").disabled = !custom;
  $("custom-distance-limit").setCustomValidity("");
  if (custom) {
    if (trip) $("custom-distance-limit").value = trip.limit;
    $("custom-distance-limit").focus();
    return;
  }
  changeDistanceLimit(Number(event.target.value));
});

$("custom-distance-limit").addEventListener("input", event => event.target.setCustomValidity(""));
$("custom-distance-limit").addEventListener("change", () => {
  const limit = distanceLimit();
  if (limit !== null) changeDistanceLimit(limit);
});

$("find-alternatives").addEventListener("click", () => {
  if (!trip) return;
  findRoadAlternatives(trip, Number($("alternative-leg").value)).catch(error => {
    console.error("Alternative Straßenwege konnten nicht geladen werden:", error);
    $("alternatives-status").textContent = `Alternative Straßenwege konnten nicht geladen werden: ${error.message}`;
  });
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const limit = distanceLimit();
  if (limit === null) return;
  const startQuery = $("start").value.trim();
  const destinationQuery = $("destination").value.trim();
  const transport = form.elements.transport.value;
  const explicitArrivalQuery = $("arrival").value.trim();
  const arrivalQuery = explicitArrivalQuery || destinationQuery;
  const localTransport = form.elements["local-transport"].value;
  const departure = $("departure").value;
  const days = Number($("days").value);
  if (!startQuery || !destinationQuery) {
    statusMessage.className = "status error";
    statusMessage.textContent = "Bitte Startpunkt und Reiseziel angeben.";
    return;
  }
  if (trip && !window.confirm("Eine neue Reise ersetzt deine bisherige Planung. Möchtest du fortfahren?")) return;
  const version = ++generation;
  trip = null;
  results.hidden = true;
  $("sights").replaceChildren();
  $("sight-search").value = "";
  $("stays").replaceChildren();
  submit.disabled = true;
  swedenSubmit.disabled = true;
  statusMessage.className = "status";
  try {
    statusMessage.textContent = "Start und Ziel werden gesucht …";
    const start = await findLocation(startQuery);
    const destinationLocation = await findLocation(destinationQuery);
    if (["train", "plane"].includes(transport) && !$("arrival").value.trim() &&
        destinationLocation.type === "country") {
      throw new Error("Bitte im Zielland einen Ort wie Stockholm angeben. Ein Bahnhof oder Flughafen ist optional.");
    }
    if (!destinationLocation.countryCode || !destinationLocation.country) throw new Error("Das Zielland konnte nicht bestimmt werden. Bitte das Reiseziel genauer angeben.");
    const country = destinationLocation.type === "country" && destinationLocation.osmType === "relation"
      ? destinationLocation : await findLocation(destinationLocation.country, destinationLocation.countryCode, "country");
    const destination = transport === "train" || transport === "plane"
      ? await findLocation(arrivalQuery, destinationLocation.countryCode, explicitArrivalQuery ? transport : "") : destinationLocation;
    const current = {
      start, destination, country, transport, destinationIsCountry: destinationLocation.type === "country",
      departure, days, localTransport, localRoundTrip: ["train", "plane"].includes(transport),
      planned: [], selected: [], sights: [], sightsShown: 60, interest: "all", loading: true, routing: false,
      limit, sightRequest: 0, unroutable: 0,
      overnights: new Map(), activeOvernights: new Map(), sightLimits: new Map(), skippedSights: new Set(), dayGaps: new Map(), stayCache: new Map(), nextRoadCache: new Map(), stayTypes: new Map(), stayWebsiteFilters: new Map(), expandedSights: new Set(), mapStays: null,
      imageCache: new Map(), wikipediaCache: new Map(), imageObservers: [], sightObservers: [], ferryCache: new Map(), stayError: null, alternativePool: []
    };
    statusMessage.textContent = "Deine Route wird erstellt …";
    current.route = await calculateRoute(current, []);
    trip = current;
    $("discovery").hidden = false;
    $("stays-section").hidden = false;
    document.querySelectorAll(".filter[data-interest]").forEach(button => {
      const active = button.dataset.interest === "all";
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    results.hidden = false;
    renderRoute(current);
    statusMessage.textContent = destinationLocation.type === "country" && destination === destinationLocation
      ? "Das Ziel ist ein ungefährer Punkt im Land, nicht eine bestimmte Stadt. Für eine genauere Route bitte einen Zielort angeben."
      : "Deine Route ist bereit. Sehenswürdigkeiten und Unterkünfte werden separat geladen.";
    await Promise.all([loadSights(current, version), loadStays(current, version)]);
    current.loading = false;
    if (!(destinationLocation.type === "country" && destination === destinationLocation) && !current.routing) {
      statusMessage.textContent = "Deine Route ist bereit. Du kannst Orte als Zwischenziele auswählen.";
    }
  } catch (error) {
    trip = null;
    results.hidden = true;
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Reise konnte nicht geplant werden: ${error.message} Bitte Eingaben und Internetverbindung prüfen.`;
  } finally {
    submit.disabled = Boolean(trip?.routing);
    swedenSubmit.disabled = Boolean(trip?.routing);
  }
});

async function startAirportBasedSwedenRoundTrip() {
  if (!form.reportValidity()) return;
  const limit = distanceLimit();
  if (limit === null) return;
  const transport = form.elements.transport.value;
  const localTransport = form.elements["local-transport"].value;
  const startQuery = $("start").value.trim();
  const destinationQuery = $("destination").value.trim();
  const explicitArrivalQuery = $("arrival").value.trim();
  const arrivalQuery = explicitArrivalQuery || destinationQuery;
  const departure = $("departure").value;
  const days = Number($("days").value);
  const interests = [...document.querySelectorAll('input[name="tour-interest"]:checked')].map(input => input.value);
  if (trip && !window.confirm("Ein neuer Rundreisevorschlag ersetzt deine bisherige Planung. Möchtest du fortfahren?")) return;
  const version = ++generation;
  trip = null;
  results.hidden = true;
  $("sights").replaceChildren();
  $("stays").replaceChildren();
  submit.disabled = true;
  swedenSubmit.disabled = true;
  statusMessage.className = "status";
  statusMessage.textContent = "Startort, Zielland und Ankunftsort werden gesucht …";
  try {
    const start = await findLocation(startQuery);
    const destinationLocation = await findLocation(destinationQuery);
    if (destinationLocation.countryCode !== "se") {
      throw new Error("Die gespeicherten Rundreisevorschläge sind derzeit nur für Schweden verfügbar.");
    }
    if (!$("arrival").value.trim() && destinationLocation.type === "country") {
      throw new Error("Bitte einen Ort in Schweden, zum Beispiel Stockholm, als Ziel angeben. Ein Bahnhof oder Flughafen ist optional.");
    }
    const country = await findLocation(destinationLocation.country, "se", "country");
    const destination = await findLocation(arrivalQuery, "se", explicitArrivalQuery ? transport : "");
    const tourOptions = ["south", "west", "east"].map(tour => {
      const stops = TravelPlanner.swedenRoundTrip("kiel", tour).slice(1, -1);
      return {
        tour, stops,
        distance: Math.min(...stops.map(stop => TravelPlanner.distanceKm(destination, stop)))
      };
    }).sort((a, b) => a.distance - b.distance);
    const selectedTour = tourOptions[0];
    $("sweden-tour").value = selectedTour.tour;
    const points = [destination, ...selectedTour.stops];
    const coordinates = points.map(point => `${point.lon},${point.lat}`).join(";");
    statusMessage.textContent = "Passende Rundreiseziele ab dem Ankunftsort werden gesucht …";
    const data = await getJson(`https://router.project-osrm.org/table/v1/driving/${coordinates}?annotations=distance`);
    const ordered = TravelPlanner.orderRoundTripStops(selectedTour.stops, data, limit);
    if (!ordered.stops.length) {
      throw new Error(`Ab diesem Ort wurde kein Rundreiseziel innerhalb von ${limit} km Straßenstrecke gefunden.`);
    }
    let planned = ordered.stops;
    if (interests.length) {
      const matrixIndexes = [0, ...ordered.indexes];
      const distances = matrixIndexes.map(from => matrixIndexes.map(to => data.distances[from][to]));
      planned = TravelPlanner.themedRoundTripStops(ordered.stops, interests, { code: "Ok", distances }, limit);
    }
    if (!planned.length) throw new Error("Für den gewählten Ort und die ausgewählten Themen wurden keine erreichbaren Rundreiseziele gefunden.");
    const tourNames = { south: "Südschweden", west: "Westschweden", east: "Ostschweden" };
    const current = {
      start, destination, country, transport, destinationIsCountry: false,
      localTransport, localRoundTrip: true, tourName: tourNames[selectedTour.tour], tourInterests: interests,
      departure, days, planned: [], selected: [], sights: [], sightsShown: 60, interest: "all", loading: true, routing: false,
      limit, sightRequest: 0, unroutable: 0,
      overnights: new Map(), activeOvernights: new Map(), sightLimits: new Map(), skippedSights: new Set(), dayGaps: new Map(), stayCache: new Map(), nextRoadCache: new Map(), stayTypes: new Map(), stayWebsiteFilters: new Map(), expandedSights: new Set(), mapStays: null,
      imageCache: new Map(), wikipediaCache: new Map(), imageObservers: [], sightObservers: [], ferryCache: new Map(), stayError: null,
      alternativePool: ["south", "west", "east"].flatMap(tour => TravelPlanner.swedenRoundTrip("kiel", tour).slice(1, -1))
    };
    current.route = await calculateRoute(current, []);
    await applyPlan(current, planned, limit);
    current.dayGaps = TravelPlanner.distributeSightDays(current.selected, days, 1);
    if (version !== generation) return;
    trip = current;
    $("tour-selection-status").textContent =
      `${current.selected.length} Rundreiseziel(e) für ${tourNames[selectedTour.tour]} ab ${destination.name} eingeplant.`;
    $("discovery").hidden = false;
    $("stays-section").hidden = false;
    results.hidden = false;
    renderRoute(current);
    statusMessage.textContent = `Die Rundreise startet und endet am Ankunftsort ${destination.name}.`;
    await Promise.all([loadSights(current, version), loadStays(current, version)]);
    current.loading = false;
    if (version === generation && !current.routing) {
      statusMessage.textContent = "Deine Rundreise ist bereit. Sehenswürdigkeiten und Unterkünfte kannst du anpassen.";
    }
  } catch (error) {
    if (version !== generation) return;
    trip = null;
    results.hidden = true;
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Rundreise konnte nicht erstellt werden: ${error.message} Bitte Eingaben und Internetverbindung prüfen.`;
  } finally {
    if (version === generation) {
      submit.disabled = Boolean(trip?.routing);
      swedenSubmit.disabled = Boolean(trip?.routing);
    }
  }
}

swedenSubmit.addEventListener("click", async () => {
  const transport = form.elements.transport.value;
  if (["train", "plane"].includes(transport)) {
    await startAirportBasedSwedenRoundTrip();
    return;
  }
  if (!["car", "camper"].includes(transport)) {
    statusMessage.className = "status error";
    statusMessage.textContent = "Bitte für die Schweden-Rundreise Auto oder Wohnmobil auswählen.";
    return;
  }
  if (!$("departure").reportValidity()) return;
  if (!$("days").reportValidity()) return;
  const limit = distanceLimit();
  if (limit === null) return;
  const tour = $("sweden-tour").value;
  const points = TravelPlanner.swedenRoundTrip($("sweden-ferry").value, tour);
  const interests = [...document.querySelectorAll('input[name="tour-interest"]:checked')].map(input => input.value);
  if (interests.length && !points.slice(1, -1).some(point => point.interests.some(interest => interests.includes(interest)))) {
    statusMessage.className = "status error";
    statusMessage.textContent = "Dieser Rundreisevorschlag enthält keine Ziele für die gewählten Themen. Bitte ein anderes Thema oder eine andere Rundreise auswählen.";
    return;
  }
  const departure = $("departure").value;
  const days = Number($("days").value);
  if (trip && !window.confirm("Ein neuer Rundreisevorschlag ersetzt deine bisherige Planung. Möchtest du fortfahren?")) return;
  const version = ++generation;
  trip = null;
  results.hidden = true;
  submit.disabled = true;
  swedenSubmit.disabled = true;
  statusMessage.className = "status";
  statusMessage.textContent = "Die Tagesetappen in Schweden werden berechnet …";
  try {
    let planned = points.slice(1, -1);
    if (interests.length) {
      const coordinates = points.slice(0, -1).map(point => `${point.lon},${point.lat}`).join(";");
      const data = await getJson(`https://router.project-osrm.org/table/v1/driving/${coordinates}?annotations=distance`);
      planned = TravelPlanner.themedRoundTripStops(planned, interests, data, limit);
    }
    const current = {
      start: points[0], destination: points[points.length - 1], country: { name: "Schweden", countryCode: "se" },
      transport, departure, days, roundTrip: true, tourName: { south: "Südschweden", west: "Westschweden", east: "Ostschweden" }[tour], tourInterests: interests, planned: [], selected: [], sights: [], sightsShown: 60, interest: "all", loading: false, routing: false,
      limit, sightRequest: 0, unroutable: 0,
      overnights: new Map(), activeOvernights: new Map(), sightLimits: new Map(), skippedSights: new Set(), dayGaps: new Map(), stayCache: new Map(), nextRoadCache: new Map(), stayTypes: new Map(), stayWebsiteFilters: new Map(), expandedSights: new Set(), mapStays: null,
      imageCache: new Map(), wikipediaCache: new Map(), imageObservers: [], sightObservers: [], ferryCache: new Map(), stayError: null,
      alternativePool: ["south", "west", "east"].flatMap(name => TravelPlanner.swedenRoundTrip($("sweden-ferry").value, name).slice(1, -1))
    };
    const target = Math.min(40, Math.max(planned.length, days + 1));
    let expansionError = null;
    try {
      statusMessage.textContent = "Zusätzliche Sehenswürdigkeiten und geeignete Straßenstrecken werden gesucht …";
      planned = await expandRoundTrip(current, planned, target);
    } catch (error) {
      console.error("Zusätzliche Sehenswürdigkeiten konnten nicht eingeplant werden:", error);
      expansionError = error.message;
    }
    await applyPlan(current, planned, current.limit);
    current.dayGaps = TravelPlanner.distributeSightDays(current.selected, days);
    if (version !== generation) return;
    trip = current;
    $("tour-selection-status").textContent = current.selected.length < target
      ? `${current.selected.length} von angestrebten ${target} Sehenswürdigkeiten eingeplant. ${expansionError ? `Die Suche nach zusätzlichen Zielen ist fehlgeschlagen: ${expansionError}` : "Es wurden nicht genügend passende und erreichbare Ziele gefunden."} Weitere Ziele lassen sich selbst hinzufügen.`
      : `${current.selected.length} Sehenswürdigkeiten eingeplant. Bis zu 40 Ziele sind möglich.`;
    $("discovery").hidden = false;
    $("stays-section").hidden = true;
    results.hidden = false;
    renderRoute(current);
    statusMessage.textContent = `${current.selected.length} Sehenswürdigkeiten eingeplant.${current.selected.length < target ? ` Das Ziel von ${target} wurde nicht erreicht; siehe Hinweis bei der Rundreiseauswahl.` : ""} Die Fährüberfahrten sind nicht in den Kilometern und Stunden enthalten.`;
    loadSights(current, version);
    results.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    trip = null;
    results.hidden = true;
    statusMessage.className = "status error";
    statusMessage.textContent = `Die Rundreise konnte nicht berechnet werden: ${error.message} Bitte später erneut versuchen.`;
  } finally {
    submit.disabled = false;
    swedenSubmit.disabled = false;
  }
});

document.querySelectorAll('input[name="tour-interest"], #sweden-tour, #sweden-ferry').forEach(control => {
  control.addEventListener("change", () => {
    if (trip?.roundTrip) {
      $("tour-selection-status").textContent = "Die aktuelle Route ist unverändert. „Rundreise anzeigen“ berechnet einen neuen Vorschlag und ersetzt die bisherige Planung.";
    }
  });
});
