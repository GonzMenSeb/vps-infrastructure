import { loadManifest } from "./manifest";

const path = process.argv[2];
if (!path || process.argv.length > 3) {
  console.error("usage: bun src/validate-manifest.ts <services.json>");
  process.exit(64);
}

try {
  const manifest = await loadManifest(path);
  console.log(`services manifest ok: ${manifest.services.length} services`);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(2);
}
