(function (root) {
  "use strict";

  const marker = '<script type="application/json" id="reiseatelier-data">';
  const endMarker = "</script>";
  const maxFileSize = 25 * 1024 * 1024;
  const mapFields = ["overnights", "activeOvernights", "sightLimits", "dayGaps", "stayTypes", "stayWebsiteFilters"];
  const fields = ["start", "destination", "country", "transport", "departure", "days", "localTransport",
    "roundTrip", "localRoundTrip", "destinationIsCountry", "tourName", "tourInterests", "planned", "selected",
    "route", "limit", "unroutable", "alternativePool"];

  function snapshot(trip, form) {
    const data = {};
    for (const field of fields) if (trip[field] !== undefined) data[field] = trip[field];
    for (const field of mapFields) data[field] = [...trip[field]];
    data.skippedSights = [...trip.skippedSights];
    return { format: "reiseatelier", version: 1, form, trip: data };
  }

  function embeddedData(data) {
    return JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, character =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }

  function parseHtml(html) {
    if (typeof html !== "string" || html.length > maxFileSize) throw new Error("Die Datei ist zu groß oder ungültig.");
    const start = html.indexOf(marker);
    if (start < 0 || html.indexOf(marker, start + marker.length) !== -1) {
      throw new Error("Keine eindeutigen Reiseatelier-Daten in der HTML-Datei gefunden.");
    }
    const end = html.indexOf(endMarker, start + marker.length);
    if (end < 0) throw new Error("Die Reisedaten sind unvollständig.");
    let data;
    try {
      data = JSON.parse(html.slice(start + marker.length, end));
    } catch (error) {
      throw new Error("Die Reisedaten sind kein gültiges JSON.");
    }
    return restore(data);
  }

  function restore(data) {
    const invalid = () => { throw new Error("Die Reisedaten sind ungültig oder unvollständig."); };
    const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
    const text = value => typeof value === "string" && value.length > 0 && value.length <= 1000;
    const optionalText = value => value === undefined || value === null || (typeof value === "string" && value.length <= 1000);
    const number = value => Number.isFinite(value) && value >= 0;
    const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
    const url = value => {
      if (value === undefined || value === null || value === "") return true;
      if (!text(value)) return false;
      try { return ["http:", "https:"].includes(new URL(value).protocol); } catch { return false; }
    };
    const coordinate = value => Array.isArray(value) && value.length >= 2 &&
      Number.isFinite(value[0]) && Math.abs(value[0]) <= 180 &&
      Number.isFinite(value[1]) && Math.abs(value[1]) <= 90;
    const geometry = (value, minimum = 2) => object(value) && value.type === "LineString" &&
      Array.isArray(value.coordinates) && value.coordinates.length >= minimum && value.coordinates.every(coordinate);
    const point = value => object(value) && text(value.name) &&
      Number.isFinite(value.lat) && Math.abs(value.lat) <= 90 &&
      Number.isFinite(value.lon) && Math.abs(value.lon) <= 180 &&
      optionalText(value.id) && optionalText(value.stayFor) && optionalText(value.wikipedia) &&
      optionalText(value.water) && optionalText(value.city) && optionalText(value.routeName) &&
      url(value.url) && url(value.website) && url(value.image) &&
      (value.interests === undefined || (Array.isArray(value.interests) && value.interests.every(text))) &&
      (value.origin === undefined || (object(value.origin) && text(value.origin.name) &&
        Number.isFinite(value.origin.lat) && Math.abs(value.origin.lat) <= 90 &&
        Number.isFinite(value.origin.lon) && Math.abs(value.origin.lon) <= 180));
    const key = value => value.id || value.url;
    const entries = (value, check) => Array.isArray(value) && value.length <= 10000 &&
      value.every(entry => Array.isArray(entry) && entry.length === 2 && text(entry[0]) && check(entry[1])) &&
      new Set(value.map(entry => entry[0])).size === value.length;
    if (!object(data) || data.format !== "reiseatelier" || data.version !== 1 || !object(data.trip) || !object(data.form)) invalid();
    const t = data.trip;
    const f = data.form;
    if (!point(t.start) || !point(t.destination) || !object(t.country) || !text(t.country.name) ||
        typeof t.country.countryCode !== "string" || !/^[a-z]{2}$/.test(t.country.countryCode) ||
        !["car", "camper", "train", "plane"].includes(t.transport) ||
        (t.localTransport !== undefined && !["", "car", "train"].includes(t.localTransport)) ||
        (["train", "plane"].includes(t.transport) && !["car", "train"].includes(t.localTransport)) ||
        typeof t.departure !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(t.departure) ||
        !Number.isFinite(Date.parse(`${t.departure}T00:00:00Z`)) ||
        new Date(`${t.departure}T00:00:00Z`).toISOString().slice(0, 10) !== t.departure ||
        !integer(t.days, 1, 365) || !integer(t.limit, 1, Math.floor(Number.MAX_SAFE_INTEGER / 1000)) ||
        (t.roundTrip !== undefined && typeof t.roundTrip !== "boolean") ||
        (t.localRoundTrip !== undefined && typeof t.localRoundTrip !== "boolean") ||
        (t.destinationIsCountry !== undefined && typeof t.destinationIsCountry !== "boolean") ||
        (t.localRoundTrip && (!["train", "plane"].includes(t.transport) ||
          !["car", "train"].includes(t.localTransport))) ||
        (t.roundTrip && (!["car", "camper"].includes(t.transport) || !text(t.tourName) ||
          !text(t.start.routeName) || !point(t.start.origin) || !text(t.start.url) || !url(t.start.url))) ||
        !Array.isArray(t.planned) || t.planned.length > (t.roundTrip || (t.localRoundTrip && t.tourName) ? 40 : 8) ||
        !t.planned.every(item => point(item) && text(key(item))) ||
        !Array.isArray(t.selected) || !t.selected.every(item => point(item) && text(key(item))) ||
        !Array.isArray(t.alternativePool) || t.alternativePool.length > 10000 ||
        !t.alternativePool.every(item => point(item) && text(key(item))) ||
        (t.roundTrip && (!Array.isArray(t.tourInterests) || !t.tourInterests.every(item =>
          ["nature", "water", "city", "museum", "capital", "island"].includes(item)))) ||
        !integer(t.unroutable, 0, 100000)) invalid();
    const keys = new Set(t.planned.map(key));
    const selectedKeys = new Set(t.selected.map(key));
    if (keys.size !== t.planned.length || selectedKeys.size !== t.selected.length ||
        t.selected.some(item => !keys.has(key(item))) ||
        !Array.isArray(t.skippedSights) || t.skippedSights.some(item => !keys.has(item) || selectedKeys.has(item)) ||
        new Set(t.skippedSights).size !== t.skippedSights.length) invalid();
    const plannedSelected = t.planned.filter(item => selectedKeys.has(key(item)));
    if (JSON.stringify(plannedSelected) !== JSON.stringify(t.selected)) invalid();
    const stay = value => point(value) && /^[NWR]\/[1-9]\d*$/.test(value.id || "") &&
      (value.nights === undefined || integer(value.nights, 1, 365));
    if (!entries(t.overnights, stay) || !entries(t.activeOvernights, stay) ||
        !entries(t.sightLimits, value => integer(value, 1, Math.floor(Number.MAX_SAFE_INTEGER / 1000))) ||
        !entries(t.dayGaps, value => integer(value, -1, 100000)) ||
        !entries(t.stayTypes, value => ["camping", "hotel", "apartment"].includes(value)) ||
        !entries(t.stayWebsiteFilters, value => typeof value === "boolean")) invalid();
    for (const name of ["overnights", "sightLimits", "stayTypes"]) {
      if (t[name].some(([id]) => !keys.has(id))) invalid();
    }
    if (t.dayGaps.some(([id]) => !keys.has(id) && id !== key(t.destination))) invalid();
    const stays = new Map(t.overnights);
    const active = new Map(t.activeOvernights);
    if ([...active].some(([id, value]) => !selectedKeys.has(id) || !stays.has(id) ||
        JSON.stringify(value) !== JSON.stringify(stays.get(id)))) invalid();
    const r = t.route;
    if (!object(r) || !number(r.distance) || !number(r.duration) ||
        (r.roadDuration !== undefined && !number(r.roadDuration)) || !geometry(r.geometry) ||
        (r.groundGeometry !== undefined && !geometry(r.groundGeometry)) ||
        !Array.isArray(r.points) || !r.points.every(point) || !Array.isArray(r.legs) ||
        r.points.length !== r.legs.length + 1 || !r.legs.every(leg => object(leg) &&
          number(leg.distance) && number(leg.duration) &&
          (leg.steps === undefined || (Array.isArray(leg.steps) && leg.steps.every(step =>
            object(step) && optionalText(step.mode) && optionalText(step.name) &&
            (step.distance === undefined || number(step.distance)) &&
            (step.duration === undefined || number(step.duration)) && geometry(step.geometry, 0)))))) invalid();
    const stops = t.selected.flatMap(item => {
      const accommodation = active.get(key(item));
      return accommodation ? [item, { ...accommodation, stayFor: key(item) }] : [item];
    });
    const expected = t.roundTrip ? [t.start, ...stops, t.destination] :
      t.localRoundTrip && stops.length ? [t.start, t.destination, ...stops, t.destination] :
      t.destinationIsCountry && stops.length && ["car", "camper"].includes(t.transport)
        ? [t.start, ...stops] : [t.start, t.destination, ...stops];
    if (expected.length !== r.points.length || expected.some((item, index) => {
      const actual = r.points[index];
      return item.name !== actual.name || item.lat !== actual.lat || item.lon !== actual.lon ||
        (key(item) || "") !== (key(actual) || "") || (item.stayFor || "") !== (actual.stayFor || "");
    })) invalid();
    if (!["start", "destination", "arrival"].every(name => typeof f[name] === "string" && f[name].length <= 200) ||
        !["kiel", "frederikshavn"].includes(f.ferry) || !["south", "west", "east"].includes(f.tour) ||
        !Array.isArray(f.interests) || !f.interests.every(item => ["nature", "water", "city", "museum", "capital", "island"].includes(item)) ||
        (f.periodStrategy !== undefined && !["preserve", "redistribute"].includes(f.periodStrategy))) invalid();
    const trip = {};
    for (const field of fields) if (t[field] !== undefined) trip[field] = t[field];
    for (const field of mapFields) trip[field] = new Map(t[field]);
    trip.skippedSights = new Set(t.skippedSights);
    return { trip, form: f };
  }

  const api = { marker, endMarker, maxFileSize, snapshot, embeddedData, parseHtml, restore };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TripFile = api;
})(globalThis);
