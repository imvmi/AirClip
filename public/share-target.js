/* Executed only inside the service worker. */
async function receiveShare(request) {
  const destination = new URL('/share', self.location.origin);
  try {
    if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('multipart/form-data')) throw ShareStore.failure('invalid');
    // Bound the body before formData() materializes shared files in memory.
    const limit = ShareStore.MAX_TOTAL + 1024 * 1024;
    if (Number(request.headers.get('Content-Length')) > limit) throw ShareStore.failure('total-large');
    if (!request.body) throw ShareStore.failure('empty');
    const reader = request.body.getReader();
    const chunks = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { await reader.cancel(); throw ShareStore.failure('total-large'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const form = await new Response(new Blob(chunks), { headers: { 'Content-Type': request.headers.get('Content-Type') } }).formData();
    destination.searchParams.set('id', await ShareStore.create(form));
  } catch (error) {
    destination.searchParams.set('error', error.code || 'receive');
  }
  // Only a random local draft ID goes into the URL; never shared text or file names.
  return new Response(null, { status: 303, headers: { Location: destination.href, 'Cache-Control': 'no-store' } });
}
