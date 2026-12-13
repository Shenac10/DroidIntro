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
}

export interface HinaiBeatmapset {
  id: number;
  artist: string;
  title: string;
  creator: string;
  status: string;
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
    throw new Error(
      "No se pudo conectar con Hinai. Comprueba tu conexión."
    );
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
): Promise<HinaiBeatmapLookup & { beatmapset: HinaiBeatmapset }> {
  const hash = md5.trim().toLowerCase();

  if (!/^[a-f0-9]{32}$/.test(hash)) {
    throw new Error("El MD5 del beatmap no es válido.");
  }

  return request(
    `${API_BASE}/md5/${hash}`
  );
}

export async function getBeatmapsetDetails(
  setId: number
): Promise<HinaiDetailsResponse> {
  if (!Number.isSafeInteger(setId) || setId <= 0) {
    throw new Error("El ID del beatmapset no es válido.");
  }

  return request(
    `${API_BASE}/s/${setId}/details?pp_enrichment=true`
  );
}
