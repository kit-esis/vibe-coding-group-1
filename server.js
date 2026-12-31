const express = require("express");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || "/app/data";
const DATA_FILE = path.join(DATA_DIR, "data.json");

const DEFAULT_CATEGORIES = [
  { id: "sight", name: "Sehenswürdigkeit", color: "#d97706", icon: "🏛️" },
  { id: "park", name: "Park", color: "#26945a", icon: "🌳" },
  { id: "restaurant", name: "Restaurant", color: "#dc4b45", icon: "🍽️" },
  { id: "cafe", name: "Café", color: "#9b6b43", icon: "☕" },
  { id: "culture", name: "Kultur", color: "#8657c5", icon: "🎭" },
  { id: "education", name: "Bildung", color: "#3478c8", icon: "🎓" },
  { id: "other", name: "Sonstiges", color: "#64748b", icon: "📍" }
];

app.set("view engine", "ejs");
app.use(express.json({ limit: "100kb" }));

let writeQueue = Promise.resolve();

async function readData() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  let data;
  try {
    data = JSON.parse(await fs.readFile(DATA_FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    data = { pois: [], categories: DEFAULT_CATEGORIES };
  }

  let migrated = false;
  if (!Array.isArray(data.tours)) { data.tours = []; migrated = true; }\n  if (!Array.isArray(data.pois)) {
    data.pois = [];
    migrated = true;
  }
  if (!Array.isArray(data.categories) || data.categories.length === 0) {
    data.categories = DEFAULT_CATEGORIES;
    migrated = true;
  }
  // Bestehende POIs ohne Kategorie erhalten eine sinnvolle Standardkategorie.
  for (const poi of data.pois) {
    if (!poi.categoryId || !data.categories.some((category) => category.id === poi.categoryId)) {
      poi.categoryId = "sight";
      migrated = true;
    }
  }
  if (migrated || !(await fileExists(DATA_FILE))) {
    await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 2), "utf8");
  }
  return data;
}

async function fileExists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function updateData(mutator) {
  // Lesen, Ändern und Schreiben gemeinsam serialisieren, damit parallele
  // Requests keine Änderungen gegenseitig überschreiben.
  const operation = writeQueue.then(async () => {
    const data = await readData();
    const result = await mutator(data);
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tempFile = DATA_FILE + ".tmp";
    await fs.writeFile(tempFile, JSON.stringify(data, null, 2), "utf8");
    await fs.rename(tempFile, DATA_FILE);
    return result;
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function validatePoi(body, categories) {
  const title = cleanText(body.title, 100);
  const description = cleanText(body.description, 2000);
  const address = cleanText(body.address, 300);
  const author = cleanText(body.author, 80);
  const categoryId = cleanText(body.categoryId, 50);
  const lat = Number(body.lat);
  const lng = Number(body.lng);

  if (!title || !description || !address || !author) {
    return { error: "Bitte fülle alle Felder aus." };
  }
  if (!categories.some((category) => category.id === categoryId)) {
    return { error: "Bitte wähle eine gültige Kategorie aus." };
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { error: "Die ausgewählte Kartenposition ist ungültig." };
  }
  return { poi: { title, description, address, author, categoryId, lat, lng } };
}

app.get("/", (req, res) => {
  res.render("index", { title: "Stadtapp" });
});

app.get("/api/categories", async (req, res, next) => {
  try {
    const data = await readData();
    res.json(data.categories);
  } catch (error) { next(error); }
});

app.get("/api/pois", async (req, res, next) => {
  try {
    const data = await readData();
    res.json(data.pois);
  } catch (error) { next(error); }
});


// Suche nach externen Adressen/Orten in Karlsruhe (OpenStreetMap Nominatim).
app.get("/api/search-addresses", async (req, res) => {
  const query = cleanText(req.query.q, 120);
  if (query.length < 3) return res.json([]);
  try {
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.search = new URLSearchParams({
      q: query + ", Karlsruhe, Deutschland",
      format: "jsonv2",
      addressdetails: "1",
      limit: "8",
      countrycodes: "de",
      viewbox: "8.30,49.08,8.55,48.95",
      bounded: "1"
    }).toString();
    const response = await fetch(url, {
      headers: {
        "User-Agent": "KarlsruheStadtApp/1.0 (WINFO student project)",
        "Accept-Language": "de"
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Nominatim request failed");
    const results = await response.json();
    res.json(results.map((item) => ({
      name: item.name || item.display_name.split(",")[0],
      address: item.display_name,
      lat: Number(item.lat),
      lng: Number(item.lon),
      type: item.type || item.class || "Ort"
    })).filter((item) => Number.isFinite(item.lat) && Number.isFinite(item.lng)));
  } catch (error) {
    console.error("Adresssuche fehlgeschlagen:", error.message);
    res.status(502).json({ error: "Die Adresssuche ist gerade nicht verfügbar." });
  }
});


// Routenberechnung über den öffentlichen OSRM-Dienst von routing.openstreetmap.de.
app.get("/api/route", async (req, res) => {
  const { profile, startLat, startLng, endLat, endLng } = req.query;
  const profiles = { walking: "routed-foot", cycling: "routed-bike", driving: "routed-car" };
  const coords = [startLat, startLng, endLat, endLng].map(Number);
  if (!profiles[profile] || coords.some((n) => !Number.isFinite(n)) ||
      coords[0] < -90 || coords[0] > 90 || coords[2] < -90 || coords[2] > 90 ||
      coords[1] < -180 || coords[1] > 180 || coords[3] < -180 || coords[3] > 180) {
    return res.status(400).json({ error: "Ungültige Routendaten." });
  }
  try {
    const [fromLat, fromLng, toLat, toLng] = coords;
    const url = `https://routing.openstreetmap.de/${profiles[profile]}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson&steps=false`;
    const response = await fetch(url, {
      headers: { "User-Agent": "KarlsruheStadtApp/1.0 (WINFO student project)" },
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error("Routing service returned " + response.status);
    const data = await response.json();
    if (data.code !== "Ok" || !data.routes || !data.routes.length) {
      return res.status(404).json({ error: "Für diese Strecke wurde keine Route gefunden." });
    }
    const route = data.routes[0];
    res.json({ geometry: route.geometry, distance: route.distance, duration: route.duration });
  } catch (error) {
    console.error("Routenberechnung fehlgeschlagen:", error.message);
    res.status(502).json({ error: "Der Routendienst ist gerade nicht erreichbar. Bitte versuche es später erneut." });
  }
});


// Mehrpunkt-Routing für gespeicherte Touren (Reihenfolge der POIs bleibt erhalten).
app.post("/api/route", async (req, res) => {
  const { profile, points } = req.body || {};
  const profiles = { walking: "routed-foot", cycling: "routed-bike", driving: "routed-car" };
  if (!profiles[profile] || !Array.isArray(points) || points.length < 2 || points.length > 50 ||
      points.some((point) => !Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lng)) ||
        Number(point.lat) < -90 || Number(point.lat) > 90 || Number(point.lng) < -180 || Number(point.lng) > 180)) {
    return res.status(400).json({ error: "Ungültige Tourdaten." });
  }
  try {
    const coordinates = points.map((point) => Number(point.lng) + "," + Number(point.lat)).join(";");
    const url = `https://routing.openstreetmap.de/${profiles[profile]}/route/v1/driving/${coordinates}?overview=full&geometries=geojson&steps=false`;
    const response = await fetch(url, {
      headers: { "User-Agent": "KarlsruheStadtApp/1.0 (WINFO student project)" },
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw new Error("Routing service returned " + response.status);
    const data = await response.json();
    if (data.code !== "Ok" || !data.routes || !data.routes.length) {
      return res.status(404).json({ error: "Für diese Tour wurde keine vollständige Route gefunden." });
    }
    const route = data.routes[0];
    res.json({ geometry: route.geometry, distance: route.distance, duration: route.duration });
  } catch (error) {
    console.error("Tour-Routing fehlgeschlagen:", error.message);
    res.status(502).json({ error: "Der Routendienst ist gerade nicht erreichbar. Bitte versuche es später erneut." });
  }
});

app.get("/api/tours", async (req, res, next) => {
  try { const data = await readData(); res.json(data.tours); }
  catch (error) { next(error); }
});

function validateTour(body, data) {
  const name = cleanText(body.name, 100);
  const mode = cleanText(body.mode, 20);
  const poiIds = Array.isArray(body.poiIds) ? body.poiIds.map((id) => cleanText(id, 80)) : [];
  if (!name) return { error: "Bitte gib der Tour einen Namen." };
  if (!["walking", "cycling", "driving"].includes(mode)) return { error: "Bitte wähle eine gültige Fortbewegungsart." };
  if (poiIds.length < 2) return { error: "Eine Tour benötigt mindestens zwei POIs." };
  if (new Set(poiIds).size !== poiIds.length || poiIds.some((id) => !data.pois.some((poi) => poi.id === id))) {
    return { error: "Die ausgewählten POIs sind ungültig oder nicht mehr vorhanden." };
  }
  return { tour: { name, mode, poiIds } };
}

app.post("/api/tours", async (req, res, next) => {
  try {
    const created = await updateData((data) => {
      const checked = validateTour(req.body, data);
      if (checked.error) return { error: checked.error };
      const tour = { id: randomUUID(), ...checked.tour, createdAt: new Date().toISOString() };
      data.tours.push(tour);
      return { tour };
    });
    if (created.error) return res.status(400).json({ error: created.error });
    res.status(201).json(created.tour);
  } catch (error) { next(error); }
});

app.put("/api/tours/:id", async (req, res, next) => {
  try {
    const updated = await updateData((data) => {
      const index = data.tours.findIndex((tour) => tour.id === req.params.id);
      if (index < 0) return { missing: true };
      const checked = validateTour(req.body, data);
      if (checked.error) return { error: checked.error };
      data.tours[index] = { ...data.tours[index], ...checked.tour, updatedAt: new Date().toISOString() };
      return { tour: data.tours[index] };
    });
    if (updated.missing) return res.status(404).json({ error: "Tour nicht gefunden." });
    if (updated.error) return res.status(400).json({ error: updated.error });
    res.json(updated.tour);
  } catch (error) { next(error); }
});

app.delete("/api/tours/:id", async (req, res, next) => {
  try {
    const deleted = await updateData((data) => {
      const index = data.tours.findIndex((tour) => tour.id === req.params.id);
      if (index < 0) return false;
      data.tours.splice(index, 1);
      return true;
    });
    if (!deleted) return res.status(404).json({ error: "Tour nicht gefunden." });
    res.status(204).end();
  } catch (error) { next(error); }
});

// Reverse-Geocoding über Nominatim; der API-Aufruf erfolgt serverseitig.
app.get("/api/reverse-geocode", async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: "Ungültige Koordinaten." });
  }

  try {
    const url = new URL("https://nominatim.openstreetmap.org/reverse");
    url.search = new URLSearchParams({
      format: "jsonv2", lat: String(lat), lon: String(lng),
      zoom: "18", addressdetails: "1"
    }).toString();
    const response = await fetch(url, {
      headers: {
        "User-Agent": "KarlsruheStadtApp/1.0 (WINFO student project)",
        "Accept-Language": "de"
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Nominatim request failed");
    const result = await response.json();
    res.json({ address: result.display_name || "" });
  } catch (error) {
    console.error("Reverse-Geocoding fehlgeschlagen:", error.message);
    res.status(502).json({ error: "Die Adresse konnte gerade nicht ermittelt werden." });
  }
});

app.post("/api/pois", async (req, res, next) => {
  try {
    const data = await readData();
    const checked = validatePoi(req.body, data.categories);
    if (checked.error) return res.status(400).json({ error: checked.error });
    const poi = await updateData((current) => {
      const created = { id: randomUUID(), ...checked.poi, createdAt: new Date().toISOString() };
      current.pois.push(created);
      return created;
    });
    res.status(201).json(poi);
  } catch (error) { next(error); }
});

app.put("/api/pois/:id", async (req, res, next) => {
  try {
    const data = await readData();
    const checked = validatePoi(req.body, data.categories);
    if (checked.error) return res.status(400).json({ error: checked.error });
    const updated = await updateData((current) => {
      const index = current.pois.findIndex((poi) => poi.id === req.params.id);
      if (index === -1) return null;
      const changed = { ...current.pois[index], ...checked.poi, updatedAt: new Date().toISOString() };
      current.pois[index] = changed;
      return changed;
    });
    if (!updated) return res.status(404).json({ error: "POI nicht gefunden." });
    res.json(updated);
  } catch (error) { next(error); }
});

app.delete("/api/pois/:id", async (req, res, next) => {
  try {
    const deleted = await updateData((data) => {
      const index = data.pois.findIndex((poi) => poi.id === req.params.id);
      if (index === -1) return false;
      data.pois.splice(index, 1);
      data.tours = data.tours.map((tour) => ({ ...tour, poiIds: tour.poiIds.filter((poiId) => poiId !== req.params.id) })).filter((tour) => tour.poiIds.length >= 2);
      return true;
    });
    if (!deleted) return res.status(404).json({ error: "POI nicht gefunden." });
    res.status(204).end();
  } catch (error) { next(error); }
});

app.use((error, req, res, next) => {
  console.error(error);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: "Interner Serverfehler." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server läuft auf Port ${PORT}`);
});
