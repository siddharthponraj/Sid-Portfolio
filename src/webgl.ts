/** False without a real GPU. Creating a 3D canvas there would crash the page or crawl. */
export const hasGpu = (() => {
  try {
    const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return Boolean(gl);
  } catch {
    return false;
  }
})();
