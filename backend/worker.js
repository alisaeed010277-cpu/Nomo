// M2 extension point — NOT implemented in M1.
// The Cloudflare Worker (auth, sync push/pull, admin, redaction) is built in
// Milestone M2 per the brief. Do not deploy this file.
export default {
  async fetch() {
    return new Response(JSON.stringify({ error: 'backend arrives in M2' }), {
      status: 501, headers: { 'content-type': 'application/json' },
    });
  },
};
