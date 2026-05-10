// Worker-specific shim for node:cluster / cluster
// The `rate-limiter-flexible` package imports cluster at module level,
// but RateLimiterCluster is never used in CF Workers.

export const isMaster = true;
export const isPrimary = true;
export const isWorker = false;
export const workers = {};

export function fork() {
    throw new Error('cluster.fork is not supported in Cloudflare Workers');
}

export function setupPrimary() {}
export function setupMaster() {}

export function on() {}
export function once() {}
export function removeListener() {}
export function removeAllListeners() {}
export function setMaxListeners() {}

export default {
    isMaster: true,
    isPrimary: true,
    isWorker: false,
    workers: {},
    fork,
    setupPrimary,
    setupMaster,
    on,
    once,
    removeListener,
    removeAllListeners,
    setMaxListeners,
};
