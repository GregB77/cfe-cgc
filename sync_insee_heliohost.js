import mysql from "mysql2/promise";
import { XMLParser } from "fast-xml-parser";

// 1. Séries INSEE
const SERIES = {
  ipc: "011814056",
  ipch: "011812231",
  energie: "011813867",
  carburants: "011816628",
  alimentation: "011813717",
}

async function run() {
  const idbanks = Object.values(SERIES).join("+");
  const url = `https://bdm.insee.fr/series/sdmx/data/SERIES_BDM/${idbanks}?startPeriod=2026-01`;

  console.log("Récupération des données INSEE...");
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Erreur API INSEE : ${response.status} ${response.statusText}`);
  }

  const xml = await response.text();
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
  });
  const parsed = parser.parse(xml);

  const rawSeries = parsed["message:StructureSpecificData"]?.["message:DataSet"]?.["Series"];
  if (!rawSeries) {
    throw new Error("Aucune série trouvée dans la réponse XML de l'INSEE.");
  }

  const seriesList = Array.isArray(rawSeries) ? rawSeries : [rawSeries];
  const idbankToKey = Object.fromEntries(
    Object.entries(SERIES).map(([key, id]) => [id, key])
  );

  const updatesByMonth = {};

  for (const s of seriesList) {
    const key = idbankToKey[String(s.IDBANK)];
    if (!key) continue;

    const obsList = Array.isArray(s.Obs) ? s.Obs : [s.Obs];
    for (const obs of obsList) {
      const period = obs.TIME_PERIOD;
      const value = parseFloat(obs.OBS_VALUE);

      if (!updatesByMonth[period]) updatesByMonth[period] = {};
      updatesByMonth[period][key] = value;
    }
  }

  // 2. Connexion et écriture dans MySQL
  const connection = await mysql.createConnection({
    host: process.env.MYSQL_HOST, // ex: tommy.heliohost.org ou johnny.heliohost.org
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    database: process.env.MYSQL_DATABASE,
  });

  try {
    for (const [period, data] of Object.entries(updatesByMonth)) {
      const vals = [
        data.ipc ?? null,
        data.ipch ?? null,
        data.energie ?? null,
        data.carburants ?? null,
        data.alimentation ?? null,
      ];

      await connection.execute(
        `INSERT INTO indices_insee (period, ipc, ipch, energie, carburants, alimentation)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           ipc = ?,
           ipch = ?,
           energie = ?,
           carburants = ?,
           alimentation = ?`,
        [period, ...vals, ...vals]
      );

      console.log(`Ligne MySQL "${period}" synchronisée :`, data);
    }
  } finally {
    await connection.end();
  }

  console.log("Synchronisation MySQL terminée.");
}

run().catch((err) => {
  console.error("Échec de la synchronisation MySQL :", err);
  process.exit(1);
});
