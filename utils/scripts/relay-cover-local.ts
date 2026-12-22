// The backend's cover job alone, for timing the relay (utils/scripts/relay-timing.ts starts it). Runs
// backend/src/jobs/cover.ts with a throwaway keeper: it can send cover deposits (anyone may deposit), but not the
// relayed withdrawals (only the relay's submitter, the production keeper), so the timing run still sends those
// to the deployed backend. Refuses to run unless the keeper is the throwaway one it was told to expect.
//
// Env: KEEPER_PRIVATE_KEY (the throwaway), EXPECT_KEEPER (its address); the RELAY_PROFILE and COVER_* settings.
const expected = process.env.EXPECT_KEEPER?.toLowerCase();
if (!expected || !process.env.KEEPER_PRIVATE_KEY) throw new Error('Set KEEPER_PRIVATE_KEY and EXPECT_KEEPER (a throwaway key)');

const { account, relayProfile, relaySettings } = await import('../../backend/src/config.ts');
if (account.address.toLowerCase() !== expected) throw new Error('The keeper is not the expected throwaway key: refusing to run');
const { runCover } = await import('../../backend/src/jobs/cover.ts');
const { log, reason } = await import('../../backend/src/tx.ts');

log(`cover job alone: keeper ${account.address}, profile ${relayProfile}, ${JSON.stringify(relaySettings)}`);
for (;;) {
  try {
    await runCover();
  } catch (error) {
    log(`cover failed: ${reason(error)}`);
  }
  await new Promise((r) => setTimeout(r, 5_000));
}
