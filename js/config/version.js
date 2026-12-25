// Single source of truth for the application release shown to the user.
// Bump together with package.json, backend WORKER_VERSION and the sw.js cache
// name on every release; the QA gate checks they agree.
export const APP_VERSION = '3.3.48';
