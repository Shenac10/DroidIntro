const API_BASE = "https://mirror.hinamizawa.ai/v3/osu/beatmaps";

export interface HinaiBeatmapLookup {
  id: number;
  beatmapset_id: number;
  checksum: string;
  version: string;
  difficulty_rating: number;
  total_length?: number;
  hit_length?: number;
  bpm?: number;
  min_bpm?: number;
  max_bpm?: number;
  is_variable_bpm?: boolean;
  total_objects?: number;
  count_circles?: number;
  count_sliders?: number;
  count_spinners?: number;
  cs?: number;
  ar?: number;
  accuracy?: number;
  drain?: number;
  max_combo?: number;
  status?: string;
  ranked?: number;
  beatmapset: HinaiBeatmapset;
}

export interface HinaiBeatmapset {
  id: number;
  artist: string;
  title: string;
  creator: string;
  status: string;
  covers?: {
    cover?: string;
    "cover@2x"?: string;
    card?: string;
  };
}

export interface HinaiDetailsResponse {
  beatmaps: HinaiBeatmapLookup[];
  artist: string;
  title: string;
  creator: string;
  status: string;
}

async function request<T>(url: string): Promise<T> {
  let response: Response;

  try {
    response = await fetch(url);
  } catch {
    throw new Error("No se pudo conectar con Hinai.");
  }

  if (!response.ok) {
    throw new Error(`Error de Hinai: HTTP ${response.status}`);
  }

  try {
    return await response.json() as T;
  } catch {
    throw new Error("Hinai devolvió una respuesta inválida.");
  }
}

export async function getBeatmapByMd5(
  md5: string
): Promise<HinaiBeatmapLookup> {
  const hash = md5.trim().toLowerCase();

  if (!/^[a-f0-9]{32}$/.test(hash)) {
    throw new Error("El MD5 del beatmap no es válido.");
  }

  return request(`${API_BASE}/md5/${hash}`);
}

export async function getBeatmapsetDetails(
  setId: number
): Promise<HinaiDetailsResponse> {
  if (!Number.isSafeInteger(setId) || setId <= 0) {
    throw new Error("El ID del beatmapset no es válido.");
  }

  return request(`${API_BASE}/s/${setId}/details?pp_enrichment=true`);
}

/**
 * Resolves the exact difficulty of a score. The md5 lookup is only used to find the set; the numbers
 * shown on screen (stars, BPM, length, objects, CS/AR/OD/HP) come from the set details entry whose
 * checksum matches the score hash, exactly like DroidCard does. Falls back to the plain lookup.
 */
export async function getExactBeatmap(md5: string): Promise<HinaiBeatmapLookup> {
  const hash = md5.trim().toLowerCase();
  const lookup = await getBeatmapByMd5(hash);

  try {
    const details = await getBeatmapsetDetails(lookup.beatmapset_id);
    const exact = details.beatmaps.find((item) => item.checksum?.toLowerCase() === hash);
    if (!exact) return lookup;

    return {
      ...lookup,
      ...Object.fromEntries(Object.entries(exact).filter(([, value]) => value != null)),
      beatmapset: {
        ...lookup.beatmapset,
        artist: details.artist || lookup.beatmapset.artist,
        title: details.title || lookup.beatmapset.title,
        creator: details.creator || lookup.beatmapset.creator,
        status: details.status || lookup.beatmapset.status,
      },
    } as HinaiBeatmapLookup;
  } catch {
    return lookup;
  }
}
