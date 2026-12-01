import { createClient } from "@supabase/supabase-js";
import { XMLParser } from "fast-xml-parser";

// 1. Initialisation avec la clé service_role (contourne la RLS côté serveur)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// 2. Vos codes idbank vérifiés sur insee.fr
const SERIES = {
  ipc: "VOTRE_IDBANK_IPC",
  ipch: "VOTRE_IDBANK_IPCH",
  energie: "VOTRE_IDBANK_ENERGIE",
  carburants: "VOTRE_IDBANK_CARBURANTS",
  alimentation: "VOTRE_IDBANK_ALIMENTATION",
};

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

  // 3. Insertion ou mise à jour dans la table "indices_insee"
  const rows = Object.entries(updatesByMonth).map(([period, data]) => ({
    period,
    ...data,
    updated_at: new Date().toISOString(),
  }));

  const { error } = await supabase
    .from("indices_insee")
    .upsert(rows, { onConflict: "period" });

  if (error) {
    throw new Error(`Erreur Supabase : ${error.message}`);
  }

  console.log(`${rows.length} mois synchronisés avec succès :`, rows);
}

run().catch((err) => {
  console.error("Échec de la synchronisation :", err);
  process.exit(1);
});
