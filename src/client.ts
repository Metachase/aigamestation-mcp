export interface FetchLike {
  (input: string | URL, init?: RequestInit): Promise<Response>;
}

export interface ApiClientOptions {
  baseUrl: string;
  token: string;
  fetch?: FetchLike;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface Me {
  id: string;
  handle: string;
  displayName: string;
  email?: string;
}

export interface Game {
  id: string;
  slug: string;
  name: string;
  description?: string;
  status: 'draft' | 'in_review' | 'live' | 'rejected' | 'suspended';
  tags?: string[];
  ageRating?: string;
  aiDisclosure?: string;
  /** AGS Points needed to unlock the full game after the free trial; 0 = free. */
  unlockPrice?: number;
  /** Free trial length in seconds for a locked game (30, 60 or 120). */
  freeSeconds?: number;
  version?: string;
  review?: ReviewReport;
  createdAt?: string;
  updatedAt?: string;
}

export interface ReviewReport {
  status: 'queued' | 'auto_review' | 'human_review' | 'approved' | 'rejected';
  summary?: string;
  scores?: Record<string, number>;
  overall?: number;
  issues?: string[];
}

export interface Analytics {
  plays: number;
  uniquePlayers: number;
  avgRating: number | null;
  ratingCount: number;
  avgPlaySeconds?: number;
  period?: string;
}

export interface CreateGameInput {
  name: string;
  description?: string;
}

export interface ScoreEntry {
  rank: number;
  name: string;
  score: number;
  updatedAt: string;
  you: boolean;
}

export interface ScoreBoard {
  gameId: string;
  total: number;
  entries: ScoreEntry[];
  you: { rank: number; score: number } | null;
}

export interface UpdateGameInput {
  name?: string;
  description?: string;
  tags?: string[];
  ageRating?: string;
  aiDisclosure?: string;
  previewVideo?: string;
  repositoryUrl?: string;
  unlockPrice?: number;
  freeSeconds?: 30 | 60 | 120;
}

export interface RegisterCreatorInput {
  displayName: string;
  email?: string;
  agent?: string;
  /** Host MCP client name/version (e.g. "claude-code/2.1.0"), for source clues only. */
  client?: string;
}

export interface RegisterCreatorResult {
  creator: Me;
  token: string;
}

export interface UploadBuildResult {
  version: string;
  status: string;
  bytes?: number;
}

export interface UploadCoverResult {
  ok: boolean;
  cover: 'png' | 'jpg' | 'webp';
  bytes: number;
  coverUrl: string;
}

export class ApiClient {
  readonly baseUrl: string;
  /** Bearer token for creator endpoints; set by creator_register / creator_link in-session. */
  token: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: ApiClientOptions) {
    const baseUrl = options.baseUrl.replace(/\/+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new ApiError(`Invalid API URL: ${options.baseUrl}`, 0, 'invalid_config');
    }
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(isLocal && parsed.protocol === 'http:')) {
      throw new ApiError(
        'AIGAMESTATION_API_URL must use https:// (http is only allowed for localhost).',
        0,
        'invalid_config',
      );
    }
    this.baseUrl = baseUrl;
    this.token = options.token;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  /** Use a new token for every following call in this session. */
  setToken(token: string): void {
    this.token = token;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
    };
    let payload: BodyInit | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: payload,
      });
    } catch (error) {
      throw new ApiError(
        `Could not reach AI Game Station API at ${this.baseUrl}: ${(error as Error).message}`,
        0,
        'network_error',
      );
    }

    const text = await response.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }

    if (!response.ok) {
      const err = data as
        | { error?: { code?: string; message?: string }; message?: string }
        | undefined;
      const message =
        err?.error?.message ??
        err?.message ??
        (typeof data === 'string' ? data : text) ??
        response.statusText;
      const code = err?.error?.code;
      if (response.status === 401) {
        throw new ApiError(
          `Unauthorized: check AIGAMESTATION_TOKEN (${message})`,
          401,
          code ?? 'unauthorized',
        );
      }
      throw new ApiError(`API error ${response.status}: ${message}`, response.status, code);
    }

    return data as T;
  }

  /** Self-serve creator registration (no token needed): returns a token shown once. */
  async register(input: RegisterCreatorInput): Promise<RegisterCreatorResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/creators`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(input),
      });
    } catch (error) {
      throw new ApiError(
        `Could not reach AI Game Station API at ${this.baseUrl}: ${(error as Error).message}`,
        0,
        'network_error',
      );
    }
    const text = await response.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    if (!response.ok) {
      const err = data as { error?: { code?: string; message?: string } } | undefined;
      throw new ApiError(`API error ${response.status}: ${err?.error?.message ?? response.statusText}`, response.status, err?.error?.code);
    }
    const result = data as RegisterCreatorResult;
    return { creator: result.creator, token: result.token };
  }

  whoami(): Promise<Me> {
    return this.request<Me>('GET', '/v1/me');
  }

  listGames(): Promise<{ games: Game[] }> {
    return this.request<{ games: Game[] }>('GET', '/v1/games?mine=1');
  }

  createGame(input: CreateGameInput): Promise<Game> {
    return this.request<Game>('POST', '/v1/games', input);
  }

  updateGame(gameId: string, patch: UpdateGameInput): Promise<Game> {
    return this.request<Game>('PATCH', `/v1/games/${encodeURIComponent(gameId)}`, patch);
  }

  getGame(gameId: string): Promise<Game> {
    return this.request<Game>('GET', `/v1/games/${encodeURIComponent(gameId)}`);
  }

  /** Uploads the cover image (multipart field "cover"). PNG, JPEG or WebP, max 2 MB. */
  async uploadCover(gameId: string, image: Buffer, filename: string, mimeType: string): Promise<UploadCoverResult> {
    const form = new FormData();
    form.append('cover', new Blob([new Uint8Array(image)], { type: mimeType }), filename);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/games/${encodeURIComponent(gameId)}/cover`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
        body: form,
      });
    } catch (error) {
      throw new ApiError(
        `Could not reach AI Game Station API at ${this.baseUrl}: ${(error as Error).message}`,
        0,
        'network_error',
      );
    }
    const text = await response.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    if (!response.ok) {
      const err = data as { error?: { code?: string; message?: string }; message?: string } | undefined;
      throw new ApiError(
        `Cover upload failed (${response.status}): ${err?.error?.message ?? err?.message ?? response.statusText}`,
        response.status,
        err?.error?.code,
      );
    }
    return data as UploadCoverResult;
  }

  async uploadBuild(gameId: string, zip: Buffer, filename = 'build.zip'): Promise<UploadBuildResult> {
    const form = new FormData();
    form.append('build', new Blob([new Uint8Array(zip)], { type: 'application/zip' }), filename);

    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.baseUrl}/v1/games/${encodeURIComponent(gameId)}/builds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/json',
          },
          body: form,
        },
      );
    } catch (error) {
      throw new ApiError(
        `Could not reach AI Game Station API at ${this.baseUrl}: ${(error as Error).message}`,
        0,
        'network_error',
      );
    }

    const text = await response.text();
    let data: unknown = undefined;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = undefined;
      }
    }
    if (!response.ok) {
      const err = data as
        | { error?: { code?: string; message?: string }; message?: string }
        | undefined;
      throw new ApiError(
        `Upload failed (${response.status}): ${err?.error?.message ?? err?.message ?? response.statusText}`,
        response.status,
        err?.error?.code,
      );
    }
    return data as UploadBuildResult;
  }

  submitReview(gameId: string): Promise<ReviewReport> {
    return this.request<ReviewReport>(
      'POST',
      `/v1/games/${encodeURIComponent(gameId)}/submit-review`,
      {},
    );
  }

  getAnalytics(gameId: string): Promise<Analytics> {
    return this.request<Analytics>(
      'GET',
      `/v1/games/${encodeURIComponent(gameId)}/analytics`,
    );
  }

  /** Built-in Game Center leaderboard: each player's best score, best first. */
  getScores(gameId: string, limit = 50): Promise<ScoreBoard> {
    return this.request<ScoreBoard>(
      'GET',
      `/v1/games/${encodeURIComponent(gameId)}/scores?limit=${limit}`,
    );
  }
}
