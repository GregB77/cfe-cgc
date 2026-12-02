import { XMLParser } from "fast-xml-parser";

// Destination par défaut : "sql", "firebase" ou "supabase" (surchargeable via env.SORTIE)
const SORTIE = process.env.SORTIE || "firebase";

// Paramètres des codes INSEE
const SERIES = {
  ipc: "011814056",
  ipch: "011812231",
  energie: "011813867",
  carburants: "011816628",
  alimentation: "011813717",
};

const TABLE = "indices_insee";

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`La variable d'environnement ${name} est obligatoire pour la sortie "${SORTIE}".`);
  }
  return value;
}

// Calcule N-1 glissant au format "AAAA-MM" (ex. "2025-12" en décembre 2026)
function getRollingStartPeriod() {
  const now = new Date();
  const year = now.getUTCFullYear() - 1;
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

async function fetchInseeData() {
  const idbanks = Object.values(SERIES).join("+");
  const startPeriod = getRollingStartPeriod();
  const url = `https://bdm.insee.fr/series/sdmx/data/SERIES_BDM/${idbanks}?startPeriod=${startPeriod}`;

  console.log(`Récupération des données INSEE depuis ${startPeriod}...`);
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    throw new Error(`Erreur API INSEE : ${response.status} ${response.statusText}`);
  }

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
  });
  const parsed = parser.parse(await response.text());
  const rawSeries = parsed["message:StructureSpecificData"]?.["message:DataSet"]?.["Series"];
  if (!rawSeries) {
    throw new Error("Aucune série trouvée dans la réponse XML de l'INSEE.");
  }

  const seriesList = Array.isArray(rawSeries) ? rawSeries : [rawSeries];
  const idbankToKey = Object.fromEntries(
    Object.entries(SERIES).map(([key, id]) => [id, key]),
  );
  const updatesByMonth = {};

  for (const series of seriesList) {
    const key = idbankToKey[String(series.IDBANK)];
    if (!key || !series.Obs) continue;

    const observations = Array.isArray(series.Obs) ? series.Obs : [series.Obs];
    for (const observation of observations) {
      const period = observation.TIME_PERIOD;
      const value = Number(observation.OBS_VALUE);
      if (!period || !Number.isFinite(value)) continue;

      updatesByMonth[period] ??= {};
      updatesByMonth[period][key] = value;
    }
  }

  if (Object.keys(updatesByMonth).length === 0) {
    throw new Error("La réponse de l'INSEE ne contient aucune observation exploitable.");
  }
  return updatesByMonth;
}

async function writeToSql(updatesByMonth) {
  const { createConnection } = await import("mysql2/promise");
  const connection = await createConnection({
    host: requireEnv("MYSQL_HOST"),
    port: Number(process.env.MYSQL_PORT || 3306),
    user: requireEnv("MYSQL_USER"),
    password: requireEnv("MYSQL_PASSWORD"),
    database: requireEnv("MYSQL_DATABASE"),
  });

  try {
    const entries = Object.entries(updatesByMonth).sort(([a], [b]) => a.localeCompare(b));
    const placeholders = entries.map(() => "(?, ?, ?, ?, ?, ?)").join(", ");
    const params = entries.flatMap(([period, data]) => [
      period,
      data.ipc ?? null,
      data.ipch ?? null,
      data.energie ?? null,
      data.carburants ?? null,
      data.alimentation ?? null,
    ]);

    await connection.query(
      `INSERT INTO ${TABLE} (period, ipc, ipch, energie, carburants, alimentation)
       VALUES ${placeholders}
       ON DUPLICATE KEY UPDATE
         ipc = VALUES(ipc),
         ipch = VALUES(ipch),
         energie = VALUES(energie),
         carburants = VALUES(carburants),
         alimentation = VALUES(alimentation)`,
      params,
    );
    console.log(`${entries.length} mois synchronisés avec SQL.`);
  } finally {
    await connection.end();
  }
}

async function writeToFirebase(updatesByMonth) {
  const { cert, deleteApp, initializeApp } = await import("firebase-admin/app");
  const { getDatabase, ServerValue } = await import("firebase-admin/database");

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(requireEnv("FIREBASE_SERVICE_ACCOUNT"));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT doit contenir un JSON valide.");
    }
    throw error;
  }

  const app = initializeApp({
    credential: cert(serviceAccount),
    databaseURL: requireEnv("FIREBASE_DATABASE_URL"),
  });

  try {
    const db = getDatabase(app);
    const payload = {};

    for (const [period, data] of Object.entries(updatesByMonth)) {
      for (const [key, value] of Object.entries(data)) {
        payload[`${period}/${key}`] = value;
      }
      payload[`${period}/updatedAt`] = ServerValue.TIMESTAMP;
    }

    await db.ref(TABLE).update(payload);
    console.log(`${Object.keys(updatesByMonth).length} mois synchronisés avec Firebase.`);
  } finally {
    await deleteApp(app);
  }
}

async function writeToSupabase(updatesByMonth) {
  const { createClient } = await import("@supabase/supabase-js");
  const supabase = createClient(
    requireEnv("SUPABASE_DATABASE_URL"),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
  );
  const rows = Object.entries(updatesByMonth).map(([period, data]) => ({
    period,
    ...data,
    updated_at: new Date().toISOString(),
  }));

  const { error } = await supabase.from(TABLE).upsert(rows, { onConflict: "period" });
  if (error) {
    throw new Error(`Erreur Supabase : ${error.message}`);
  }
  console.log(`${rows.length} mois synchronisés avec Supabase.`);
}

async function run() {
  const writers = {
    sql: writeToSql,
    firebase: writeToFirebase,
    supabase: writeToSupabase,
  };
  const writer = writers[SORTIE];
  if (!writer) {
    throw new Error(`Sortie inconnue : "${SORTIE}". Valeurs autorisées : ${Object.keys(writers).join(", ")}.`);
  }

  const updatesByMonth = await fetchInseeData();
  await writer(updatesByMonth);
  console.log(`Synchronisation ${SORTIE} terminée.`);
}

run().catch((error) => {
  console.error(`Échec de la synchronisation ${SORTIE} :`, error);
  process.exitCode = 1;
});
