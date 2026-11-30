import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
const maintenance = vi.hoisted(() => ({ blocked: false }));
vi.mock('../../src/utils/localAiMaintenance.js', () => ({ checkLocalAiMaintenance: async () => {
    if (maintenance.blocked) throw new Error('maintenance needs operator recovery');
} }));
afterEach(() => { maintenance.blocked = false; });
describe('inference lease maintenance boundary', () => {
    it('refuses a new inference owner during durable maintenance and releases the rejected listener', async () => {
        vi.resetModules();
        const { acquireOmlxLease } = await import('../../src/utils/omlxProvider.js');
        const directory = await mkdtemp(join(tmpdir(), 'maintenance-lease-'));
        const probe = createServer();
        await new Promise<void>((resolve, reject) => {
            probe.once('error', reject);
            probe.listen(0, '127.0.0.1', () => { probe.off('error', reject); resolve(); });
        });
        const address = probe.address();
        await new Promise<void>(resolve => probe.close(() => resolve()));
        if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP address');
        const { port } = address;
        maintenance.blocked = true;
        await expect(acquireOmlxLease(port, { stateDirectory: directory })).rejects.toThrow('operator recovery');
        maintenance.blocked = false;
        const release = await acquireOmlxLease(port, { stateDirectory: directory });
        await release();
    });
});
