import { KNOWN_SITES, type SiteConfig } from '@tender/connectors';
import { Site } from '@tender/core';

/** Adds the verified portals once; later edits made by users are left alone. */
export async function seedSites() {
  for (const site of KNOWN_SITES) await Site.updateOne({ key: site.key }, { $setOnInsert: site }, { upsert: true });
}

export async function loadSites(key?: string): Promise<SiteConfig[]> {
  const sites = await Site.find(key ? { key } : { enabled: true }).lean();
  if (!sites.length) throw new Error(key ? `no site with key "${key}"` : 'no enabled sites; run the seed command first');
  return sites as unknown as SiteConfig[];
}
