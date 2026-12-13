// M2 extension point: backend API client. M1 makes NO network calls.
export async function apiCall() { throw new Error('sync-not-enabled-in-m1'); }
