import { getSetting, setSetting } from './database.js';

const SETTING_KEY = 'buildingProfile';

export const KFW55_PROFILE = Object.freeze({
  name: 'KfW 55 Effizienzhaus (2023 · FBH 35/28 °C)',
  areaM2: 193.7,
  designFlowC: 35,
  designReturnC: 28,
  bivalenceTempC: -2,
  annualHeatHeatingKwh: 6926,
  annualHeatHotWaterKwh: 3777,
  annualElectricityWpKwh: 3606,
  annualElectricityTotalKwh: 4275,
  referenceJazDin: 3.31,
  targetJazGood: 4.2
});

const numericRanges = {
  areaM2: [1, 100000],
  designFlowC: [-10, 90],
  designReturnC: [-10, 90],
  bivalenceTempC: [-40, 30],
  annualHeatHeatingKwh: [0, 10000000],
  annualHeatHotWaterKwh: [0, 10000000],
  annualElectricityWpKwh: [0, 10000000],
  annualElectricityTotalKwh: [0, 10000000],
  referenceJazDin: [0.1, 10],
  targetJazGood: [0.1, 10]
};

export function validateBuildingProfile(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Bitte ein gültiges Gebäudeprofil angeben.');
  }
  const profile = { ...KFW55_PROFILE };
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 120) {
    throw new Error('Der Profilname muss zwischen 1 und 120 Zeichen lang sein.');
  }
  profile.name = name;
  for (const [key, [minimum, maximum]] of Object.entries(numericRanges)) {
    const value = Number(input[key]);
    if (!Number.isFinite(value) || value < minimum || value > maximum) {
      throw new Error(`${key} muss zwischen ${minimum} und ${maximum} liegen.`);
    }
    profile[key] = value;
  }
  if (profile.designFlowC <= profile.designReturnC) {
    throw new Error('Die Auslegungs-Vorlauftemperatur muss über der Rücklauftemperatur liegen.');
  }
  return profile;
}

export function getBuildingProfile(db) {
  const stored = getSetting(db, SETTING_KEY, null);
  if (stored === null) return saveBuildingProfile(db, KFW55_PROFILE);
  try {
    return validateBuildingProfile(JSON.parse(stored));
  } catch (error) {
    throw new Error(`Das gespeicherte Gebäudeprofil ist ungültig: ${error.message}`);
  }
}

export function saveBuildingProfile(db, input) {
  const profile = validateBuildingProfile(input);
  setSetting(db, SETTING_KEY, JSON.stringify(profile));
  return profile;
}

export function resetBuildingProfile(db) {
  return saveBuildingProfile(db, KFW55_PROFILE);
}
