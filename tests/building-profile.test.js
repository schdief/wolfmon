import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/server/database.js';
import {
  getBuildingProfile, KFW55_PROFILE, resetBuildingProfile, saveBuildingProfile
} from '../src/server/building-profile.js';

test('persists an editable anonymous profile and restores the KfW-55 defaults', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wolfmon-profile-'));
  const db = openDatabase(path.join(folder, 'profile.sqlite'));
  t.after(() => {
    db.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });
  assert.deepEqual(getBuildingProfile(db), KFW55_PROFILE);
  const changed = saveBuildingProfile(db, { ...KFW55_PROFILE, areaM2: 205, targetJazGood: 4.4 });
  assert.equal(changed.areaM2, 205);
  assert.equal(getBuildingProfile(db).targetJazGood, 4.4);
  assert.deepEqual(resetBuildingProfile(db), KFW55_PROFILE);
});

test('rejects invalid profile values and an inverted floor-heating design', () => {
  assert.throws(() => saveBuildingProfile({ prepare() {} }, { ...KFW55_PROFILE, areaM2: -1 }), /areaM2/);
  assert.throws(() => saveBuildingProfile({ prepare() {} }, {
    ...KFW55_PROFILE, designFlowC: 28, designReturnC: 35
  }), /Vorlauftemperatur/);
});
