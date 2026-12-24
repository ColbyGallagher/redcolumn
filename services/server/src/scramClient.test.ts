import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scramClient, SIGN_IN_REFUSED } from './scramClient.ts';
import { databaseProxy, IMPOSTORS } from './testImpostor.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();

describe('the SCRAM-only pg client', () => {
  for (const asked of IMPOSTORS) {
    it(`gives a database that answers "${asked}" neither the password nor a query`, async () => {
      const database = await databaseProxy('postgres://someone:fictional-password@127.0.0.1:5432/x');
      try {
        database.become(asked);
        let refused = 0;
        const client = new (scramClient(() => refused++))({ connectionString: database.url, connectionTimeoutMillis: 5000, query_timeout: 5000 });
        client.on('error', () => {});
        const attempt = client.connect().then(() => client.query('SELECT 1'));
        await assert.rejects(attempt, asked === 'early-final' || asked === 'forged' ? Error : { code: SIGN_IN_REFUSED });
        // At once, not when the other end goes on to do something else.
        assert.equal(refused, 1);
        // Anything it was about to send has arrived by now.
        await new Promise((resolve) => setTimeout(resolve, 100));
        database.assertNothingGiven(asked);
        assert.equal(refused, 1);
        client.end().catch(() => {});
      } finally {
        database.close();
      }
    });
  }

  it('signs in to a database that asks for SCRAM', { skip: !DATABASE_URL && 'DATABASE_URL is not set' }, async () => {
    const client = new (scramClient())({ connectionString: DATABASE_URL });
    await client.connect();
    assert.deepEqual((await client.query('SELECT 1 AS one')).rows, [{ one: 1 }]);
    await client.end();
  });
});
