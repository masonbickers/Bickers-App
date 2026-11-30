import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkshopSubmissionHandler } from '../server/workshopSubmission.js';

const uid = 'technician';
const companyId = 'company';
const clerkUserId = 'user_fixture';
const clerkSessionId = 'sess_fixture';
const employeeId = 'employee';
const token = {
  uid, firebase: { sign_in_provider: 'custom' }, auth_time: 1795996800,
  authMethod: 'clerk', clerkUserId, clerkSessionId, clerkLeaseVersion: 1,
  verifiedClerkEmail: true, identityLinkVersion: 2, identityCompanyId: companyId,
  identityEmployeeId: employeeId,
};
const lease = {
  uid, companyId, clerkUserId, clerkSessionId, status: 'active',
  sessionCreatedAt: token.auth_time - 60, validUntilMs: Number.MAX_SAFE_INTEGER,
};
const user = {
  uid, companyId, employeeId, clerkUserId, isEnabled: true, appAccess: { service: true },
  authMigrationState: 'clerk-only', clerkLeaseRequired: true, clerkSessionLeases: { [clerkSessionId]: lease },
};
const baseRecord = { vehicleId: 'van', serviceDateOnly: '2026-12-01', signedBy: 'Technician' };
const fullService = { kind: 'service', record: { ...baseRecord, serviceType: 'Full service' } };
const forms = [
  ['full service', 'serviceRecords', fullService],
  ['minor service', 'serviceRecords', { kind: 'minor', record: { ...baseRecord, serviceType: 'Interim service' } }],
  ['general repair', 'serviceRecords', { record: { ...baseRecord, serviceType: 'General repair', recordType: 'repair', workSummary: 'Fixture repair' } }],
  ['MOT pre-check', 'motPreChecks', { kind: 'mot', record: { vehicleId: 'van', precheckDateOnly: '2026-12-01', precheckDateTime: '2026-12-01T12:00:00Z', status: 'Ready for MOT', signedBy: 'Technician' } }],
  ['defect report', 'defectReports', { kind: 'defect', record: { vehicleId: 'van', description: 'Fixture defect', severity: 'General' } }],
];

async function submit({ body = fullService, profile = user, claims = token, vehicleCompany = companyId, workshopRequest } = {}) {
  const rows = new Map([
    ['users/' + uid, profile],
    ['employees/' + employeeId, { uid, companyId }],
    ['vehicles/van', { companyId: vehicleCompany }],
    ...(workshopRequest ? [['workshopRequests/request', workshopRequest]] : []),
  ]);
  const db = {
    collection: name => ({
      doc: id => ({ id, path: name + '/' + id }),
      where: () => ({ query: name }),
    }),
    async runTransaction(run) {
      const writes = [];
      const result = await run({
        get: async ref => {
          if (ref.query) {
            assert.equal(ref.query, 'maintenanceBookings');
            return { docs: [] };
          }
          return { exists: rows.has(ref.path), data: () => structuredClone(rows.get(ref.path)) };
        },
        set: (ref, data) => writes.push([ref.path, data]),
        create: (ref, data) => writes.push([ref.path, data]),
        update: (ref, data) => writes.push([ref.path, { ...rows.get(ref.path), ...data }]),
      });
      for (const [path, data] of writes) rows.set(path, data);
      return result;
    },
  };
  const handler = createWorkshopSubmissionHandler({ db, verifyIdToken: async (bearer, checkRevoked) => {
    assert.equal(bearer, 'fixture-token');
    assert.equal(checkRevoked, true);
    return claims;
  } });
  const send = async () => {
    const response = {
      statusCode: 200, status(code) { this.statusCode = code; return this; },
      set() {}, json(value) { return value; },
    };
    const result = await handler({
      headers: { authorization: 'Bearer fixture-token' },
      body: { ...body, recordId: 'form', ownerUid: uid },
    }, response);
    return { status: response.statusCode, result };
  };
  return { ...await send(), rows, retry: send };
}

for (const [name, collection, body] of forms) {
  test('an active Clerk session can submit ' + name + ' and replay it', async () => {
    const { status, result, rows, retry } = await submit({ body });
    assert.equal(status, 200, JSON.stringify(result));
    assert.equal(rows.get(collection + '/form').submittedByUid, uid);
    assert.equal(rows.get(collection + '/form').companyId, companyId);
    const replay = await retry();
    assert.equal(replay.status, 200);
    assert.equal(replay.result.replayed, true);
  });
}

test('a Clerk Service form completes its linked Workshop request', async () => {
  const { status, result, rows } = await submit({
    body: { ...fullService, record: { ...fullService.record, workshopRequestId: 'request', workshopWorkType: 'full_service' } },
    workshopRequest: { companyId, status: 'open', assetId: 'van', workType: 'full_service' },
  });
  assert.equal(status, 200, JSON.stringify(result));
  assert.equal(rows.get('workshopRequests/request').status, 'completed');
  assert.equal(rows.get('workshopRequests/request').formRecordId, 'form');
});

const withLease = patch => ({ ...user, clerkSessionLeases: { [clerkSessionId]: { ...lease, ...patch } } });
const denied = [
  ['expired Clerk lease', { profile: withLease({ validUntilMs: 0 }) }, 401],
  ['revoked Clerk lease', { profile: withLease({ status: 'inactive' }) }, 401],
  ['Clerk recovery required', { profile: { ...user, clerkPasswordResetAfter: token.auth_time } }, 401],
  ['account session revoked', { profile: { ...user, sessionValidAfter: token.auth_time } }, 401],
  ['unverified Clerk identity', { claims: { ...token, verifiedClerkEmail: false } }, 401],
  ['mismatched Clerk employee', { claims: { ...token, identityEmployeeId: 'other-employee' } }, 401],
  ['unrelated custom provider', { claims: { ...token, authMethod: 'other' } }, 401],
  ['foreign company asset', { vehicleCompany: 'other-company' }, 403],
  ['missing Workshop access', { profile: { ...user, appAccess: { user: true } } }, 403],
  ['job-only access', { profile: { ...user, jobOnlyAccess: true } }, 403],
];
for (const [name, options, expectedStatus] of denied) {
  test(name + ' cannot write a Workshop record', async () => {
    const { status, result, rows } = await submit(options);
    assert.equal(status, expectedStatus, JSON.stringify(result));
    assert.equal(rows.has('serviceRecords/form'), false);
    assert.equal(rows.get('vehicles/van').serviceHistory, undefined);
  });
}

test('an eligible Firebase password session can still save', async () => {
  const { status, result } = await submit({
    profile: { uid, companyId, employeeId, isEnabled: true, appAccess: { service: true } },
    claims: { uid, auth_time: token.auth_time, firebase: { sign_in_provider: 'password' } },
  });
  assert.equal(status, 200, JSON.stringify(result));
});
