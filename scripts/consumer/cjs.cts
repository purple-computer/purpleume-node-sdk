// Compiled (not run) by scripts/build.mjs: the package as a CommonJS
// consumer sees it (`require`), resolved by name through "exports".
import purpleume = require('@purpleume/server');

const token: string = purpleume.createToken('pum_sk_...', { room: 'standup', identity: 'user-42' });
const client: purpleume.PurpleumeClient = new purpleume.PurpleumeClient({ apiSecret: 'pum_sk_...' });
const event: purpleume.Event = purpleume.verifyWebhook('', 't=1,v1=00', 'whsec_...');
if (event.type === 'participant.left') {
  const reason: string | undefined = event.data.reason;
  void reason;
}
void [token, client];

// @ts-expect-error -- proves the types resolved: an untyped module would accept this
void purpleume.createToken(42, {});
