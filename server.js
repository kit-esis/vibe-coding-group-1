const express = require("express");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || "/app/data";
const DATA_FILE = path.join(DATA_DIR, "data.json");

app.set("view engine", "ejs");
app.use(express.json({ limit: "100kb" }));

let writeQueue = Promise.resolve();

async function readData() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = await fs.readFile(DATA_FILE, "utf8");
    const data = JSON.parse(raw);
    return { pois: Array.isArray(data.pois) ? data.pois : [] };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const initial = { pois: [] };
    await fs.writeFile(DATA_FILE, JSON.stringify(initial, null, 2), "utf8");
    return initial;
  }
}

async function saveData(data) {
  // Serialisiert Schreibvorgänge und ersetzt die Datei atomar.
  const operation = writeQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tempFile = DATA_FILE + ".tmp";
    await fs.writeFile(tempFile, JSON.stringify(data, null, 2), "utf8");
    await fs.rename(tempFile, DATA_FILE);
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function validatePoi(body) {
  const title = cleanText(body.title, 100);
  const description = cleanText(body.description, 2000);
  const address = cleanText(body.address, 300);
  const author = cleanText(body.author, 80);
  const lat = Number(body.lat);
  const lng = Number(body.lng);

  if (!title || !description || !address || !author) {
    return { error: "Bitte fülle alle Felder aus." };
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { error: "Die ausgewählte Kartenposition ist ungültig." };
  }
  return { poi: { title, description, address, author, lat, lng } };
}

app.get("/", (req, res) => {
  res.render("index", { title: "Stadtapp" });
});

app.get("/api/pois", async (req, res, next) => {
  try {
    const data = await readData();
    res.json(data.pois);
  } catch (error) {
    next(error);
  }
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
      format: "jsonv2",
      lat: String(lat),
      lon: String(lng),
      zoom: "18",
      addressdetails: "1"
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
    const checked = validatePoi(req.body);
    if (checked.error) return res.status(400).json({ error: checked.error });

    const data = await readData();
    const poi = { id: randomUUID(), ...checked.poi, createdAt: new Date().toISOString() };
    data.pois.push(poi);
    await saveData(data);
    res.status(201).json(poi);
  } catch (error) {
    next(error);
  }
});

app.put("/api/pois/:id", async (req, res, next) => {
  try {
    const checked = validatePoi(req.body);
    if (checked.error) return res.status(400).json({ error: checked.error });

    const data = await readData();
    const index = data.pois.findIndex((poi) => poi.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: "POI nicht gefunden." });

    const updated = {
      ...data.pois[index],
      ...checked.poi,
      updatedAt: new Date().toISOString()
    };
    data.pois[index] = updated;
    await saveData(data);
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

app.delete("/api/pois/:id", async (req, res, next) => {
  try {
    const data = await readData();
    const index = data.pois.findIndex((poi) => poi.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: "POI nicht gefunden." });
    data.pois.splice(index, 1);
    await saveData(data);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.use((error, req, res, next) => {
  console.error(error);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: "Interner Serverfehler." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server läuft auf Port ${PORT}`);
});
