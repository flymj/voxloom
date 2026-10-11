import { test } from 'bun:test';
import { marketplaceAcceptance, marketplaceMissingResourceAcceptance } from './helpers/plugin-marketplace-harness.ts';

test('fourth plugin production CLI/HTTP/Runtime lifecycle isolates shared-Agent callers and revoked grants', async () => {
  await marketplaceAcceptance();
}, 300_000);

test('production Console refuses missing plugin resources before Runtime or CLI side effects', async () => {
  await marketplaceMissingResourceAcceptance();
}, 120_000);
