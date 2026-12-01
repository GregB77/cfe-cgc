import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { XMLParser } from "fast-xml-parser";

// 1. Initialisation de Firebase via le secret GitHub
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

// 2. Vos séries INSEE (remplacez par vos codes idbank vérifiés sur insee.fr)
const SERIES = {
  ipc: "001763852",
  ipch: "001762489",
  energie: "001763865",
  carburants: "001763870",
  alimentation: "001763855",
};

async function run() {
  const idbanks = Object.values(SERIES).join("+");
  const url = `https://bdm.insee.fr/series/sdmx/data/SERIES_BDM/${idbanks}?lastNObservations=1`;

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

    const obs = Array.isArray(s.Obs) ? s.Obs[s.Obs.length - 1] : s.Obs;
    const period = obs.TIME_PERIOD; // ex: "2026-11"
    const value = parseFloat(obs.OBS_VALUE);

    if (!updatesByMonth[period]) updatesByMonth[period] = {};
    updatesByMonth[period][key] = value;
  }

  // 3. Enregistrement dans Firestore (collection "indices_insee", 1 document par mois)
  for (const [period, data] of Object.entries(updatesByMonth)) {
    await db
      .collection("indices_insee")
      .doc(period)
      .set({ ...data, updatedAt: FieldValue.serverTimestamp() }, { merge: true });

    console.log(`Document "${period}" mis à jour :`, data);
  }

  console.log("Synchronisation terminée.");
}

run().catch((err) => {
  console.error("Échec de la synchronisation :", err);
  process.exit(1);
});
