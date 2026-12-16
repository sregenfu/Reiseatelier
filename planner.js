(function (root) {
  "use strict";

  function distanceKm(a, b) {
    const radians = value => value * Math.PI / 180;
    const dLat = radians(b.lat - a.lat);
    const dLon = radians(b.lon - a.lon);
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(Math.max(0, 1 - x)));
  }

  function roadStayResults(places, data, limitKm = 100) {
    const distances = data.distances?.[0];
    const durations = data.durations?.[0];
    if (data.code !== "Ok" || !Array.isArray(distances) || !Array.isArray(durations) ||
        distances.length !== places.length || durations.length !== places.length) {
      throw new Error("Ungültige Antwort für Straßenentfernungen.");
    }
    let unroutable = 0;
    const routed = places.flatMap((place, index) => {
      const distance = distances[index];
      const duration = durations[index];
      if (distance === null && duration === null) {
        unroutable++;
        return [];
      }
      if (!Number.isFinite(distance) || distance < 0 || !Number.isFinite(duration) || duration < 0) {
        throw new Error("Ungültige Straßenentfernung oder Fahrzeit.");
      }
      return distance <= limitKm * 1000 ? [{ ...place, roadDistance: distance, roadDuration: duration }] : [];
    });
    return { places: routed, unroutable };
  }

  function overpassStays(data, point, limitKm) {
    if (!Array.isArray(data.elements) || data.remark) {
      throw new Error("Die alternative Unterkunftssuche lieferte keine vollständige Antwort.");
    }
    const types = { node: "N", way: "W", relation: "R" };
    const seen = new Set();
    const places = data.elements.flatMap(element => {
      const osmType = types[element.type];
      const lat = element.lat ?? element.center?.lat;
      const lon = element.lon ?? element.center?.lon;
      const tags = element.tags || {};
      const name = typeof tags.name === "string" ? tags.name.trim() : "";
      if (!osmType || !Number.isSafeInteger(element.id) || element.id <= 0 ||
          !Number.isFinite(lat) || !Number.isFinite(lon) || !name) return [];
      const id = `${osmType}/${element.id}`;
      if (seen.has(id)) return [];
      seen.add(id);
      const place = {
        id, lat, lon, name,
        city: tags["addr:city"] || ""
      };
      return distanceKm(point, place) <= limitKm ? [place] : [];
    });
    places.sort((a, b) => distanceKm(point, a) - distanceKm(point, b));
    return { places: places.slice(0, 75), limited: places.length > 75 };
  }

  function stayMetadata(tags) {
    return {
      website: safeWebsite(tags.website || tags["contact:website"] || tags.url),
      image: safeWebsite(tags.image),
      waterfront: tags.waterfront === "yes" || tags.location === "waterfront"
    };
  }

  function staysNearWater(places, data) {
    if (!Array.isArray(data.elements) || data.remark || data.elements.length !== places.length) {
      throw new Error("Die Wassersuche lieferte keine vollständige Antwort.");
    }
    return places.map((place, index) => {
      const element = data.elements[index];
      const count = element?.tags?.total;
      if (element?.type !== "count" || typeof count !== "string" || !/^\d+$/.test(count)) {
        throw new Error("Die Wassersuche lieferte ungültige Ergebnisse.");
      }
      return { ...place, waterNearby: Number(count) > 0 };
    }).sort((a, b) => Number(b.waterNearby) - Number(a.waterNearby) ||
      Number(Boolean(b.waterfront)) - Number(Boolean(a.waterfront)) || a.roadDistance - b.roadDistance);
  }

  function planPoints(start, sights, overnights) {
    const points = [start];
    const indexes = sights.map(sight => {
      const sightIndex = points.push(sight) - 1;
      const stay = overnights.get(sightKey(sight));
      const nextIndex = stay ? points.push(stay) - 1 : sightIndex;
      return { sightIndex, nextIndex };
    });
    return { points, indexes };
  }

  function filterSightPlan(sights, indexes, data, limitKm, sightLimits = new Map()) {
    const distances = data.distances;
    const size = 1 + indexes.reduce((total, item) => total + (item.nextIndex === item.sightIndex ? 1 : 2), 0);
    if (data.code !== "Ok" || !Array.isArray(distances) || distances.length !== size ||
        distances.some(row => !Array.isArray(row) || row.length !== size)) {
      throw new Error("Ungültige Antwort für Sehenswürdigkeiten-Routen.");
    }
    let from = 0;
    let fromLimit = limitKm;
    let fromStay = false;
    let unroutable = 0;
    const activeStayKeys = [];
    const selected = sights.filter((sight, index) => {
      const distance = distances[from][indexes[index].sightIndex];
      if (distance === null) {
        unroutable++;
        return false;
      }
      if (!Number.isFinite(distance) || distance < 0) throw new Error("Ungültige Straßenentfernung zur Sehenswürdigkeit.");
      if (distance > fromLimit * 1000 && !fromStay) return false;
      from = indexes[index].sightIndex;
      fromLimit = sightLimits.get(sightKey(sight)) ?? limitKm;
      fromStay = false;
      if (indexes[index].nextIndex !== from) {
        const stayDistance = distances[from][indexes[index].nextIndex];
        if (stayDistance === null) unroutable++;
        else if (!Number.isFinite(stayDistance) || stayDistance < 0) throw new Error("Ungültige Straßenentfernung zur Unterkunft.");
        else if (stayDistance <= fromLimit * 1000) {
          activeStayKeys.push(sightKey(sight));
          from = indexes[index].nextIndex;
          fromStay = true;
        }
      }
      return true;
    });
    return { selected, activeStayKeys, unroutable };
  }

  function roadToNextResults(places, data) {
    if (data.code !== "Ok" || !Array.isArray(data.distances) || !Array.isArray(data.durations) ||
        data.distances.length !== places.length || data.durations.length !== places.length) {
      throw new Error("Ungültige Antwort zur nächsten Sehenswürdigkeit.");
    }
    return places.map((place, index) => {
      const distances = data.distances[index];
      const durations = data.durations[index];
      if (!Array.isArray(distances) || distances.length !== 1 || !Array.isArray(durations) || durations.length !== 1) {
        throw new Error("Ungültige Antwort zur nächsten Sehenswürdigkeit.");
      }
      const distance = distances[0];
      const duration = durations[0];
      if (distance === null && duration === null) return { ...place, nextDistance: null, nextDuration: null };
      if (!Number.isFinite(distance) || distance < 0 || !Number.isFinite(duration) || duration < 0) {
        throw new Error("Ungültige Straßenstrecke zur nächsten Sehenswürdigkeit.");
      }
      return { ...place, nextDistance: distance, nextDuration: duration };
    });
  }

  function breakMinutes(drivingSeconds) {
    return Math.max(0, Math.ceil(drivingSeconds / 7200) - 1) * 15;
  }

  function estimateRoute(start, destination, selected, transport, returnToDestination = false) {
    const points = [start, destination, ...selected];
    if (returnToDestination && selected.length) points.push(destination);
    const legs = points.slice(1).map((point, index) => {
      const straight = distanceKm(points[index], point);
      const flight = transport === "plane" && index === 0;
      const distance = straight * (flight ? 1 : 1.3);
      const duration = flight ? (distance / 800 + 2) * 3600 : distance / 80 * 3600;
      return { distance: distance * 1000, duration, flight };
    });
    return {
      distance: legs.reduce((total, leg) => total + leg.distance, 0),
      duration: legs.reduce((total, leg) => total + (leg.duration ?? 0), 0),
      legs,
      points,
      geometry: { type: "LineString", coordinates: points.map(point => [point.lon, point.lat]) }
    };
  }

  function combineArrivalWithRoad(estimate, road) {
    const arrival = estimate.legs[0];
    const points = road.points ? [estimate.points[0], ...road.points] : estimate.points;
    return {
      distance: arrival.distance + road.distance,
      duration: arrival.duration + road.duration,
      roadDuration: road.duration,
      legs: [arrival, ...road.legs],
      points,
      geometry: { type: "LineString", coordinates: estimate.geometry.coordinates.slice(0, 2) },
      groundGeometry: road.geometry
    };
  }

  function countrySightsQuery(relationId) {
    if (!Number.isSafeInteger(relationId) || relationId <= 0) throw new Error("Ungültige Ländergrenze für die Suche.");
    return `[out:json][timeout:90];area(${3600000000 + relationId})->.country;(` +
      'nwr(area.country)["name"]["tourism"~"^(attraction|museum|gallery|zoo|theme_park|aquarium|viewpoint)$"];' +
      'nwr(area.country)["name"]["historic"~"^(castle|monument|memorial|archaeological_site|ruins)$"];' +
      'nwr(area.country)["name"]["natural"~"^(waterfall|peak|cave_entrance)$"];' +
      'nwr(area.country)["name"]["boundary"="national_park"];' +
      ');out center;';
  }

  function countrySights(elements) {
    if (!Array.isArray(elements)) throw new Error("Ungültige Antwort der Sehenswürdigkeitensuche.");
    return elements.flatMap(element => {
      const lat = element.lat ?? element.center?.lat;
      const lon = element.lon ?? element.center?.lon;
      const tags = element.tags || {};
      const name = typeof tags.name === "string" ? tags.name.trim() : "";
      if (!["node", "way", "relation"].includes(element.type) || !Number.isSafeInteger(element.id) ||
          !Number.isFinite(lat) || !Number.isFinite(lon) || !name) return [];
      const interests = classifyPlace(tags["name:de"] || name, []);
      if (tags.natural === "waterfall" || tags.waterway === "waterfall") interests.push("waterfall", "water", "nature");
      else if (tags.natural || ["national_park", "protected_area"].includes(tags.boundary) || tags.leisure === "nature_reserve") interests.push("nature");
      if (tags.historic || ["museum", "gallery"].includes(tags.tourism)) interests.push("city");
      return [{
        id: `${element.type}/${element.id}`, name: tags["name:de"] || name, lat, lon, interests: [...new Set(interests)],
        wikipedia: tags.wikipedia,
        url: `https://www.openstreetmap.org/${element.type}/${element.id}`
      }];
    });
  }

  const gothenburgFerries = {
    kiel: {
      name: "Göteborg, Deutschland-Terminal",
      lat: 57.6938, lon: 11.9144,
      routeName: "Kiel – Göteborg",
      origin: { name: "Kiel, Schwedenkai", lat: 54.31999, lon: 10.139069 },
      url: "https://www.stenaline.de/routen/kiel-goeteborg"
    },
    frederikshavn: {
      name: "Göteborg, Dänemark-Terminal",
      lat: 57.701195, lon: 11.947163,
      routeName: "Frederikshavn – Göteborg",
      origin: { name: "Frederikshavn, Fährterminal", lat: 57.43459, lon: 10.54365 },
      url: "https://www.stenaline.de/routen/frederikshavn-goeteborg"
    }
  };

  const swedenStops = [
    { name: "Festung Varberg", lat: 57.1060369, lon: 12.2400065, water: "Kattegat", wikipedia: "sv:Varbergs fästning", url: "https://www.openstreetmap.org/way/1314877925" },
    { name: "Strand Tylösand", lat: 56.6521318, lon: 12.730575, water: "Kattegat", wikipedia: "sv:Tylösand", url: "https://www.openstreetmap.org/relation/10228276" },
    { name: "Kärnan, Helsingborg", lat: 56.0482891, lon: 12.6974928, wikipedia: "sv:Kärnan", url: "https://www.openstreetmap.org/way/236992894" },
    { name: "Nationalpark Söderåsen, Skäralid", lat: 56.0388105, lon: 13.2514313, wikipedia: "sv:Söderåsens nationalpark", url: "https://www.openstreetmap.org/node/332642241" },
    { name: "Botanischer Garten, Lund", lat: 55.7042584, lon: 13.2031918, wikipedia: "sv:Botaniska trädgården, Lund", url: "https://www.openstreetmap.org/way/13713494" },
    { name: "Ales stenar, Kåseberga", lat: 55.3826539, lon: 14.0544115, water: "Ostsee", wikipedia: "sv:Ales stenar", url: "https://www.openstreetmap.org/way/26095864" },
    { name: "Naturum Vattenriket, Kristianstad", lat: 56.0285595, lon: 14.1471509, url: "https://www.openstreetmap.org/node/1373897203" },
    { name: "Dom von Växjö", lat: 56.87737, lon: 14.8121306, wikipedia: "sv:Växjö domkyrka", url: "https://www.openstreetmap.org/way/30749764" },
    { name: "Nationalpark Store Mosse, Naturum", lat: 57.2994435, lon: 13.9326573, wikipedia: "sv:Store Mosse nationalpark", url: "https://www.openstreetmap.org/way/169593893" },
    { name: "Jönköping am Vättern", lat: 57.7825634, lon: 14.165719, water: "Vättern", wikipedia: "sv:Jönköping", url: "https://www.openstreetmap.org/node/191664748" },
    { name: "Hafen Hjo am Vättern", lat: 58.3022421, lon: 14.295557, water: "Vättern", wikipedia: "sv:Hjo", url: "https://www.openstreetmap.org/node/973607952" },
    { name: "Trollhättefallen, Trollhättan", lat: 58.2817479, lon: 12.2779767, wikipedia: "sv:Trollhättefallen", url: "https://www.openstreetmap.org/node/9926043286" }
  ];

  const westSwedenStops = [
    { name: "Botanischer Garten Göteborg", lat: 57.6801174, lon: 11.9540754, id: "relation/8670031", url: "https://www.openstreetmap.org/relation/8670031" },
    { name: "Festung Bohus, Kungälv", lat: 57.8618236, lon: 12.0000113, id: "way/1206478078", url: "https://www.openstreetmap.org/way/1206478078" },
    { name: "Havets Hus, Lysekil", lat: 58.2691669, lon: 11.4320568, id: "way/342502801", water: "Skagerrak", url: "https://www.openstreetmap.org/way/342502801" },
    { name: "Smögenbryggan", lat: 58.3539359, lon: 11.2213755, id: "way/174102020", water: "Skagerrak", url: "https://www.openstreetmap.org/way/174102020" },
    { name: "Nordens Ark", lat: 58.4398623, lon: 11.4331875, id: "relation/10984397", url: "https://www.openstreetmap.org/relation/10984397" },
    { name: "Vitlycke Museum", lat: 58.7012366, lon: 11.3407761, id: "way/390018900", url: "https://www.openstreetmap.org/way/390018900" },
    { name: "Håverud", lat: 58.8237245, lon: 12.4151414, id: "node/304874809", url: "https://www.openstreetmap.org/node/304874809" },
    { name: "Schloss Läckö", lat: 58.6752188, lon: 13.2193688, id: "relation/1619392", water: "Vänern", url: "https://www.openstreetmap.org/relation/1619392" },
    { name: "Vänersborgs Museum", lat: 58.3798407, lon: 12.3291683, id: "way/300892847", water: "Vänern", url: "https://www.openstreetmap.org/way/300892847" },
    swedenStops[11],
    { name: "Schloss Nääs", lat: 57.8163430, lon: 12.4012284, id: "way/315812470", url: "https://www.openstreetmap.org/way/315812470" },
    { name: "Slottskogen, Göteborg", lat: 57.6840674, lon: 11.9440708, id: "node/10068219418", url: "https://www.openstreetmap.org/node/10068219418" }
  ];

  const eastSwedenStops = [
    { name: "Borås", lat: 57.7210839, lon: 12.9407407, id: "node/1643360977", interests: ["city"] },
    { ...swedenStops[9], interests: ["city", "water"] },
    { name: "Gränna am Vättern", lat: 58.0250583, lon: 14.4673146, id: "node/270662109", water: "Vättern", interests: ["city", "water"] },
    { name: "Schloss Vadstena", lat: 58.4459556, lon: 14.8826411, id: "relation/2233258", water: "Vättern", interests: ["city", "water"] },
    { name: "Linköping", lat: 58.4098135, lon: 15.6245252, id: "node/20975578", interests: ["city"] },
    { name: "Norrköping", lat: 58.5909124, lon: 16.1903511, id: "node/27431648", interests: ["city"] },
    { name: "Nyköping", lat: 58.7545409, lon: 17.0120656, id: "node/11094836", interests: ["city"] },
    { name: "Trosa", lat: 58.8967057, lon: 17.5478116, id: "node/112026297", water: "Ostsee", interests: ["city", "water"] },
    { name: "Hellasgården, Nacka", lat: 59.2892759, lon: 18.160774, id: "node/291502365", interests: ["nature", "water"] },
    { name: "Gamla Stan, Stockholm", lat: 59.3233049, lon: 18.0670022, id: "node/4225502323", water: "Ostsee", interests: ["city", "capital", "island", "water"] },
    { name: "Vasa-Museum, Stockholm", lat: 59.3281453, lon: 18.0913682, id: "way/27288534", interests: ["museum", "capital", "island"] },
    { name: "Vaxholm, Stockholmer Schären", lat: 59.40406, lon: 18.331331, id: "node/80275734", water: "Ostsee", interests: ["city", "water", "island"] },
    { name: "Uppsala", lat: 59.8586126, lon: 17.6387436, id: "node/25735371", interests: ["city"] },
    { name: "Västerås", lat: 59.6110992, lon: 16.5463679, id: "node/27513227", water: "Mälaren", interests: ["city", "water"] },
    { name: "Schloss Örebro", lat: 59.2739668, lon: 15.2155382, id: "relation/1521058", interests: ["city"] },
    { name: "Nationalpark Tiveden", lat: 58.7156534, lon: 14.6149559, id: "relation/1125853", interests: ["nature"] },
    { name: "Mariestad", lat: 58.7093225, lon: 13.8228754, id: "node/27430678", water: "Vänern", interests: ["city", "water"] }
  ].map(place => ({ ...place, url: place.url || `https://www.openstreetmap.org/${place.id}` }));

  const swedenInterests = {
    "Festung Varberg": ["city", "water"], "Strand Tylösand": ["nature", "water"],
    "Kärnan, Helsingborg": ["city"], "Nationalpark Söderåsen, Skäralid": ["nature"],
    "Botanischer Garten, Lund": ["nature", "city"], "Ales stenar, Kåseberga": ["nature", "water"],
    "Naturum Vattenriket, Kristianstad": ["nature", "water"],
    "Dom von Växjö": ["city"], "Nationalpark Store Mosse, Naturum": ["nature"],
    "Jönköping am Vättern": ["city", "water"], "Hafen Hjo am Vättern": ["city", "water"],
    "Trollhättefallen, Trollhättan": ["nature", "water"],
    "Botanischer Garten Göteborg": ["nature", "city"], "Festung Bohus, Kungälv": ["city"],
    "Havets Hus, Lysekil": ["nature", "water"], "Smögenbryggan": ["city", "water", "island"],
    "Nordens Ark": ["nature"], "Vitlycke Museum": ["museum"],
    "Håverud": ["water"], "Schloss Läckö": ["city", "water"],
    "Vänersborgs Museum": ["museum", "water"], "Schloss Nääs": ["city"],
    "Slottskogen, Göteborg": ["nature", "city"]
  };

  function swedenRoundTrip(ferry, tour = "south") {
    const terminal = gothenburgFerries[ferry];
    if (!terminal) throw new Error("Bitte eine gültige Fährverbindung auswählen.");
    const tours = { south: swedenStops, west: westSwedenStops, east: eastSwedenStops };
    if (!Object.prototype.hasOwnProperty.call(tours, tour)) throw new Error("Bitte einen gültigen Rundreisevorschlag auswählen.");
    return [terminal, ...tours[tour].map(stop => ({ ...stop, interests: stop.interests || swedenInterests[stop.name] })), terminal];
  }

  function orderRoundTripStops(stops, data, limitKm) {
    const distances = data?.distances;
    const size = stops.length + 1;
    if (!data || !Number.isFinite(limitKm) || limitKm <= 0 || data.code !== "Ok" ||
        !Array.isArray(distances) || distances.length !== size ||
        distances.some(row => !Array.isArray(row) || row.length !== size ||
          row.some(value => value !== null && (!Number.isFinite(value) || value < 0)))) {
      throw new Error("Ungültige Straßenentfernungen für die Rundreise.");
    }
    const remaining = new Set(stops.map((_, index) => index + 1));
    const indexes = [];
    let from = 0;
    while (remaining.size) {
      let nearest = null;
      for (const index of remaining) {
        const distance = distances[from][index];
        if (distance === null || distance > limitKm * 1000) continue;
        if (!nearest || distance < nearest.distance) nearest = { index, distance };
      }
      if (!nearest) break;
      indexes.push(nearest.index);
      remaining.delete(nearest.index);
      from = nearest.index;
    }
    return { indexes, stops: indexes.map(index => stops[index - 1]) };
  }

  function themedRoundTripStops(stops, interests, data, limitKm) {
    const size = stops.length + 1;
    const distances = data.distances;
    if (data.code !== "Ok" || !Array.isArray(distances) || distances.length !== size ||
        distances.some(row => !Array.isArray(row) || row.length !== size ||
          row.some(value => value !== null && (!Number.isFinite(value) || value < 0)))) {
      throw new Error("Ungültige Antwort für die Themenroute.");
    }
    const targets = stops.flatMap((stop, index) =>
      stop.interests.some(interest => interests.includes(interest)) ? [index + 1] : []);
    if (!targets.length) throw new Error("Dieser Rundreisevorschlag enthält keine Ziele für die gewählten Themen.");
    const included = new Set(targets);
    let from = 0;
    for (const target of targets) {
      const previous = Array(target + 1).fill(-1);
      previous[from] = from;
      for (let to = from + 1; to <= target; to++) {
        for (let via = from; via < to; via++) {
          if (previous[via] !== -1 && distances[via][to] !== null && distances[via][to] <= limitKm * 1000) {
            previous[to] = via;
            break;
          }
        }
      }
      if (previous[target] === -1) continue;
      for (let at = previous[target]; at !== from; at = previous[at]) included.add(at);
      from = target;
    }
    const targetSet = new Set(targets);
    return [...included].sort((a, b) => a - b).map(index =>
      ({ ...stops[index - 1], themeStopover: !targetSet.has(index) }));
  }

  function addRouteCandidates(start, planned, end, candidates, data, limitKm, target) {
    const points = [start, ...planned, end, ...candidates];
    const distances = data.distances;
    if (data.code !== "Ok" || !Array.isArray(distances) || distances.length !== points.length ||
        distances.some(row => !Array.isArray(row) || row.length !== points.length ||
          row.some(value => value !== null && (!Number.isFinite(value) || value < 0)))) {
      throw new Error("Ungültige Antwort für zusätzliche Sehenswürdigkeiten.");
    }
    const terminalIndex = planned.length + 1;
    const route = Array.from({ length: terminalIndex + 1 }, (_, index) => index);
    const remaining = candidates.map((_, index) => terminalIndex + 1 + index);
    while (route.length - 2 < target && remaining.length) {
      let best = null;
      for (const candidate of remaining) {
        for (let index = 0; index < route.length - 1; index++) {
          const from = route[index];
          const to = route[index + 1];
          const before = distances[from][candidate];
          const after = distances[candidate][to];
          const direct = distances[from][to];
          if (before === null || after === null || direct === null || before > limitKm * 1000 ||
              (to !== terminalIndex && after > limitKm * 1000)) continue;
          const detour = before + after - direct;
          if (!best || detour < best.detour) best = { candidate, index, detour };
        }
      }
      if (!best) break;
      route.splice(best.index + 1, 0, best.candidate);
      remaining.splice(remaining.indexOf(best.candidate), 1);
    }
    return route.slice(1, -1).map(index =>
      index > terminalIndex ? { ...points[index], autoAdded: true } : points[index]);
  }

  function sightKey(point) {
    return point.id || point.url;
  }

  function withOvernights(sights, overnights) {
    return sights.flatMap(sight => {
      const key = sightKey(sight);
      const stay = overnights.get(key);
      return stay ? [sight, { ...stay, stayFor: key }] : [sight];
    });
  }

  function groupLegs(route) {
    const groups = [];
    for (let index = 0; index < route.legs.length; index++) {
      const start = route.points[index];
      const sight = route.points[index + 1];
      const legs = [route.legs[index]];
      let stay = null;
      if (route.points[index + 2]?.stayFor === sightKey(sight) && sightKey(sight)) {
        stay = route.points[index + 2];
        legs.push(route.legs[++index]);
      }
      groups.push({
        start, sight, stay, legs,
        distance: legs.reduce((total, leg) => total + leg.distance, 0),
        duration: legs.reduce((total, leg) => total + (leg.duration ?? 0), 0)
      });
    }
    return groups;
  }

  function distributeSightDays(sights, days, firstDay = 2) {
    const gaps = new Map();
    const lastSightDay = Math.max(firstDay, days - 1);
    let previous = firstDay;
    sights.forEach((sight, index) => {
      const day = sights.length === 1 ? firstDay :
        firstDay + Math.floor(index * (lastSightDay - firstDay) / (sights.length - 1));
      const gap = day - previous - (index ? 1 : 0);
      if (gap) gaps.set(sightKey(sight), gap);
      previous = day;
    });
    return gaps;
  }

  function scheduleLegs(groups, overnights, firstDay = 1, dayGaps = new Map()) {
    let day = firstDay;
    let previous = null;
    const stages = groups.map(group => {
      const gap = dayGaps.get(sightKey(group.sight)) ?? 0;
      if (!Number.isInteger(gap) || gap < -1) throw new Error("Ungültige Tageszuordnung.");
      if (!previous) day += Math.max(0, gap);
      else day += previous.nights ? previous.nights + Math.max(0, gap) : 1 + gap;
      let nights = 0;
      if (group.stay) {
        const stay = overnights.get(group.stay.stayFor);
        if (!stay) throw new Error("Die Unterkunft der Etappe fehlt.");
        nights = stay.nights ?? 1;
        if (!Number.isInteger(nights) || nights < 1 || nights > 365) throw new Error("Ungültige Anzahl an Übernachtungen.");
      }
      const stage = { ...group, day, nights };
      previous = stage;
      return stage;
    });
    const last = stages[stages.length - 1];
    return { stages, totalDays: last ? last.day + last.nights : Math.max(1, firstDay - 1) };
  }

  function redistributeStageDays(groups, overnights, dayGaps, days, firstDay = 1) {
    if (!Number.isInteger(days) || days < 1 || !Number.isInteger(firstDay) || firstDay < 1) {
      throw new Error("Bitte eine gültige Reisedauer eingeben.");
    }
    const { stages } = scheduleLegs(groups, overnights, firstDay, dayGaps);
    if (!stages.length) return { fits: true, dayGaps: new Map(dayGaps), minimumDays: Math.max(1, firstDay - 1) };
    const minimumDays = firstDay + stages.reduce((total, stage) => total + stage.nights, 0);
    if (minimumDays > days) return { fits: false, dayGaps: new Map(dayGaps), minimumDays };
    const extra = days - minimumDays;
    const updated = new Map(dayGaps);
    const seen = new Set();
    let previousDay = firstDay;
    stages.forEach((stage, index) => {
      const previous = stages[index - 1];
      const extraForStage = stages.length > 1 ? Math.floor(extra * index / (stages.length - 1)) : 0;
      const previousExtra = stages.length > 1 && index > 0 ? Math.floor(extra * (index - 1) / (stages.length - 1)) : 0;
      const day = index ? previousDay + previous.nights + extraForStage - previousExtra : firstDay;
      const gap = index ? day - previousDay - (previous.nights || 1) : 0;
      const key = sightKey(stage.sight);
      if (!key && gap !== 0) throw new Error("Eine Etappe kann nicht eindeutig für die Tagesverteilung zugeordnet werden.");
      if (key) {
        if (seen.has(key)) throw new Error("Eine Etappe ist für die Tagesverteilung mehrfach vorhanden.");
        seen.add(key);
        if (gap) updated.set(key, gap);
        else updated.delete(key);
      }
      previousDay = day;
    });
    return { fits: true, dayGaps: updated, minimumDays };
  }

  function moveStageDay(stages, overnights, dayGaps, index, day, firstDay = 1) {
    if (!Number.isInteger(index) || index < 0 || index >= stages.length ||
        !Number.isInteger(day) || day < 1) throw new Error("Bitte einen gültigen Tag eingeben.");
    const stage = stages[index];
    const key = sightKey(stage.sight);
    if (!key) throw new Error("Die Sehenswürdigkeit für diese Tageszuordnung fehlt.");
    const previous = stages[index - 1];
    const earliest = previous ? previous.day : firstDay;
    if (day < earliest) throw new Error(`Der Tag darf nicht vor Tag ${earliest} liegen.`);
    const nextOvernights = new Map(overnights);
    const nextGaps = new Map(dayGaps);
    if (previous?.stay) {
      const nights = day - previous.day;
      if (nights < 1) throw new Error("Nach einer Unterkunft beginnt das nächste Ziel frühestens am nächsten Tag.");
      if (nights > 365) throw new Error("Eine Unterkunft kann höchstens 365 Nächte umfassen.");
      const stayKey = previous.stay.stayFor;
      const stay = nextOvernights.get(stayKey);
      if (!stay) throw new Error("Die Unterkunft der vorherigen Etappe fehlt.");
      nextOvernights.set(stayKey, { ...stay, nights });
      nextGaps.delete(key);
    } else {
      nextGaps.set(key, day - earliest - (previous ? 1 : 0));
    }
    return { overnights: nextOvernights, dayGaps: nextGaps };
  }

  function outsidePlanLegs(route, selected, limitKm, firstRoadLeg = 0, sightLimits = new Map()) {
    const keys = new Set(selected.map(sightKey));
    const sights = [];
    const stays = [];
    route.legs.forEach((leg, index) => {
      if (index < firstRoadLeg) return;
      const point = route.points[index + 1];
      const from = route.points[index];
      const fromKey = from.stayFor || sightKey(from);
      const max = sightLimits.get(point.stayFor || fromKey) ?? limitKm;
      if (leg.distance <= max * 1000) return;
      if (point.stayFor) stays.push(point.stayFor);
      else if (!from.stayFor && keys.has(sightKey(point))) sights.push(sightKey(point));
    });
    return { sights, stays };
  }

  function roadLegCoordinates(leg) {
    if (!Array.isArray(leg?.steps)) throw new Error("Straßengeometrie der Etappe fehlt.");
    const points = [];
    for (const step of leg.steps) {
      if (!Array.isArray(step.geometry?.coordinates)) throw new Error("Straßengeometrie der Etappe fehlt.");
      for (const point of step.geometry.coordinates) {
        if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
          throw new Error("Ungültige Straßengeometrie.");
        }
        const last = points[points.length - 1];
        if (!last || last[0] !== point[0] || last[1] !== point[1]) points.push(point);
      }
    }
    if (points.length < 2) throw new Error("Straßengeometrie der Etappe ist unvollständig.");
    return points;
  }

  function replaceRoadLeg(route, index, alternative) {
    if (!Number.isInteger(index) || index < 0 || index >= route.legs.length ||
        alternative.legs?.length !== 1 || !Number.isFinite(alternative.distance) ||
        !Number.isFinite(alternative.duration) || alternative.distance < 0 || alternative.duration < 0) {
      throw new Error("Ungültige alternative Straßenroute.");
    }
    const original = roadLegCoordinates(route.legs[index]);
    const replacement = roadLegCoordinates(alternative.legs[0]);
    const toPoint = ([lon, lat]) => ({ lon, lat });
    if (distanceKm(toPoint(original[0]), toPoint(replacement[0])) > 0.02 ||
        distanceKm(toPoint(original[original.length - 1]), toPoint(replacement[replacement.length - 1])) > 0.02) {
      throw new Error("Alternative Route hat abweichende Straßenanschlüsse.");
    }
    const legs = route.legs.map((leg, legIndex) => legIndex === index ? alternative.legs[0] : leg);
    const coordinates = legs.flatMap(roadLegCoordinates);
    return {
      ...route, legs,
      distance: route.distance - route.legs[index].distance + alternative.distance,
      duration: route.duration - route.legs[index].duration + alternative.duration,
      geometry: { type: "LineString", coordinates }
    };
  }

  function ferrySegments(route) {
    const segments = [];
    route.legs.forEach((leg, legIndex) => {
      let previous = null;
      (leg.steps || []).forEach(step => {
        if (step.mode !== "ferry") {
          previous = null;
          return;
        }
        const coordinates = (step.geometry?.coordinates || []).filter(point =>
          Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1])
        );
        if (!previous || (step.name && previous.name !== "Fährverbindung" && step.name !== previous.name)) {
          previous = { name: step.name || "Fährverbindung", legIndex, coordinates: [], distance: 0, duration: 0 };
          segments.push(previous);
        }
        if (previous.name === "Fährverbindung" && step.name) previous.name = step.name;
        previous.coordinates.push(...coordinates);
        previous.distance += step.distance || 0;
        previous.duration += step.duration || 0;
      });
    });
    return segments;
  }

  function matchingFerryWays(elements, coordinates) {
    const nodes = new Map(elements.filter(element => element.type === "node").map(node => [node.id, node]));
    const routePoints = coordinates.map(([lon, lat]) => ({ lat, lon }));
    return elements.filter(element => {
      if (element.type !== "way" || element.tags?.route !== "ferry" ||
          element.tags.motor_vehicle === "no" || element.tags.motorcar === "no" || !Array.isArray(element.nodes)) return false;
      const points = element.nodes.map(id => nodes.get(id)).filter(node => Number.isFinite(node?.lat) && Number.isFinite(node?.lon));
      const matches = points.filter(point => routePoints.some(routePoint => distanceKm(point, routePoint) <= 0.03)).length;
      return points.length === element.nodes.length && points.length >= 2 && matches >= 2 && matches / points.length >= 0.6;
    });
  }

  function sampleRoute(coordinates, limit) {
    if (coordinates.length <= limit) return coordinates;
    return Array.from({ length: limit }, (_, index) =>
      coordinates[Math.round(index * (coordinates.length - 1) / (limit - 1))]
    );
  }

  function classifyPlace(title, categories) {
    const text = `${title} ${categories.join(" ")}`.toLocaleLowerCase("de");
    const result = [];
    if (/wasserfall|wasserfälle|fallhöhen|cascad/.test(text)) result.push("waterfall");
    if (/natur|nationalpark|naturpark|landschaft|wald|berg|insel|schutzgebiet|gebirge|naturreservat/.test(text)) result.push("nature");
    if (/wasser|see\b|meer|küste|strand|fluss|bucht|hafen|insel|fjord/.test(text)) result.push("water");
    if (/stadt|gemeinde|bauwerk|museum|schloss|kirche|burg|denkmal|palast|platz\b|altstadt|theater|kathedrale/.test(text)) result.push("city");
    return result;
  }

  function addDays(date, days) {
    const [year, month, day] = date.split("-").map(Number);
    const result = new Date(Date.UTC(year, month - 1, day + days - 1));
    return result.toISOString().slice(0, 10);
  }

  function safeWebsite(value) {
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
    } catch {
      return null;
    }
  }

  const api = { distanceKm, roadStayResults, overpassStays, stayMetadata, staysNearWater, roadToNextResults, planPoints, filterSightPlan, breakMinutes, estimateRoute, combineArrivalWithRoad, countrySightsQuery, countrySights, swedenRoundTrip, orderRoundTripStops, themedRoundTripStops, addRouteCandidates, sightKey, withOvernights, groupLegs, distributeSightDays, scheduleLegs, redistributeStageDays, moveStageDay, outsidePlanLegs, roadLegCoordinates, replaceRoadLeg, ferrySegments, matchingFerryWays, sampleRoute, classifyPlace, addDays, safeWebsite };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TravelPlanner = api;
})(globalThis);
