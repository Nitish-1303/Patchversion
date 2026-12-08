import crypto from 'crypto';
import { verifyGitHubWebhookSignature } from './webhook-verifier';
import {
  applyUnifiedDiffToContents,
  listPathsInUnifiedDiff,
  type PatchedFileContent,
} from './patch-commit';
import {
  GitHubTransport,
  NetworkGitHubTransport,
  OfflineMockTransport,
  GitHubAppNotConfiguredError,
  RepositoryTreeTruncatedError,
  UnhandledMockRequestError,
} from './transport';
import {
  selectAdoptablePr,
  PrIdentityMismatchError,
} from '../pr-bot/identity-marker';

export {
  type GitHubTransport,
  NetworkGitHubTransport,
  OfflineMockTransport,
  GitHubAppNotConfiguredError,
  RepositoryTreeTruncatedError,
  UnhandledMockRequestError,
};

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  webhookSecret: string;
  clientId?: string;
  clientSecret?: string;
  transport?: GitHubTransport;
}

export interface GitHubRepoInfo {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  defaultBranch: string;
  isPrivate: boolean;
  htmlUrl: string;
}

export interface CreatedPullRequest {
  number: number;
  url: string;
  htmlUrl: string;
  branch: string;
  baseBranch?: string;
  commitSha: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  isDraft?: boolean;
  isSimulation?: boolean;
  deliveryBlockedReason?: string;
  /** Set when returned from identity-verified 422 recovery (never from first-match heuristic). */
  adoptedAfterCreateConflict?: boolean;
}

/** Hard page cap for List Pulls pagination (per_page=100 → up to 1000 PRs). */
export const PULL_REQUEST_LOOKUP_MAX_PAGES = 10;
export const PULL_REQUEST_LOOKUP_PER_PAGE = 100;

export type PullRequestLookupFailureReason =
  | 'http_error'
  | 'timeout'
  | 'network'
  | 'rate_limit'
  | 'auth'
  | 'malformed'
  | 'pagination_error'
  | 'pagination_limit';

/**
 * Typed branch PR lookup. API errors are never represented as an empty complete list.
 * Empty complete = successful exhaustive lookup with zero candidates.
 */
export type PullRequestLookupResult =
  | {
      status: 'complete';
      candidates: CreatedPullRequest[];
      pagesFetched: number;
    }
  | {
      status: 'incomplete';
      reason: Extract<
        PullRequestLookupFailureReason,
        'pagination_limit' | 'malformed' | 'pagination_error'
      >;
      candidates: CreatedPullRequest[];
      pagesFetched: number;
      detail: string;
    }
  | {
      status: 'failed';
      reason: PullRequestLookupFailureReason;
      statusCode?: number;
      detail: string;
      candidates: [];
      pagesFetched: number;
    };

/** Trusted identity context required for 422 create-conflict adoption. */
export interface CreatePullRequestIdentityContext {
  expectedTenantId: string;
  expectedPatchId: string;
  expectedBranch: string;
  expectedBaseBranch: string;
  expectedCommitSha: string;
  expectedRepositoryFullName: string;
  expectedGithubInstallationId?: number | null;
  observedGithubInstallationId?: number | null;
  requireProductionMetadata?: boolean;
}

export class GitHubPullRequestLookupError extends Error {
  readonly code = 'GITHUB_PR_LOOKUP_FAILED';
  readonly reason: PullRequestLookupFailureReason;
  readonly statusCode?: number;

  constructor(reason: PullRequestLookupFailureReason, detail: string, statusCode?: number) {
    super(detail);
    this.name = 'GitHubPullRequestLookupError';
    this.reason = reason;
    this.statusCode = statusCode;
  }
}

/**
 * Robust GitHub API Client for TryPatchBay.
 * Supports GitHub App JWT authentication, installation tokens,
 * repository discovery, branch creation, commit creation, and real PR creation.
 * All HTTP requests route exclusively through an injectable GitHubTransport.
 */
export class GitHubClient {
  private config: GitHubAppConfig | null;
  private transport: GitHubTransport;
  private tokenCache: Map<number, { token: string; expiresAt: number }> = new Map();
  private mockPullRequests: Map<string, CreatedPullRequest> = new Map();
  private mockPullRequestLists: Map<string, CreatedPullRequest[]> = new Map();
  private mockPullRequestLookupResults: Map<string, PullRequestLookupResult> = new Map();
  /** When set, createPullRequest bypasses the in-memory mock short-circuit and hits transport (for 422 tests). */
  private mockCreatePullRequestForceHttp: Set<string> = new Set();
  private isTransportExplicitlyInjected = false;

  constructor(config?: GitHubAppConfig | null, transport?: GitHubTransport) {
    this.config = config ?? null;
    if (transport) {
      this.transport = transport;
      this.isTransportExplicitlyInjected = true;
    } else if (config?.transport) {
      this.transport = config.transport;
      this.isTransportExplicitlyInjected = true;
    } else {
      this.transport = new NetworkGitHubTransport();
      this.isTransportExplicitlyInjected = false;
    }
  }

  setTransport(transport: GitHubTransport): void {
    this.transport = transport;
    this.isTransportExplicitlyInjected = true;
  }

  getTransport(): GitHubTransport {
    return this.transport;
  }

  setConfig(config: GitHubAppConfig | null): void {
    this.config = config;
    if (config?.transport) {
      this.transport = config.transport;
      this.isTransportExplicitlyInjected = true;
    }
  }

  isConfigured(): boolean {
    return Boolean(this.config?.appId && this.config?.privateKey);
  }

  /**
   * Generates a signed RS256 JWT for GitHub App authentication.
   */
  generateAppJwt(): string {
    if (!this.config?.appId || !this.config?.privateKey) {
      throw new GitHubAppNotConfiguredError('generateAppJwt');
    }

    const header = {
      alg: 'RS256',
      typ: 'JWT',
    };

    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iat: now - 60, // 60 seconds in the past for clock drift
      exp: now + 9 * 60, // 9 minutes expiration (max 10 minutes)
      iss: this.config.appId,
    };

    const encodeBase64Url = (obj: object): string => {
      return Buffer.from(JSON.stringify(obj))
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
    };

    const encodedHeader = encodeBase64Url(header);
    const encodedPayload = encodeBase64Url(payload);
    const message = `${encodedHeader}.${encodedPayload}`;

    const signer = crypto.createSign('RSA-SHA256');
    signer.update(message);
    const signature = signer
      .sign(this.config.privateKey, 'base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    return `${message}.${signature}`;
  }

  /**
   * Gets an installation access token for a given GitHub App installation ID.
   * Path 1: POST https://api.github.com/app/installations/:id/access_tokens
   */
  async getInstallationToken(installationId: number): Promise<string> {
    const cached = this.tokenCache.get(installationId);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return cached.token;
    }

    if (!this.isConfigured()) {
      throw new GitHubAppNotConfiguredError('getInstallationToken');
    }

    const jwt = this.generateAppJwt();
    const response = await this.transport.fetch(
      `https://api.github.com/app/installations/${installationId}/access_tokens`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'TryPatchBay-Engine',
        },
      },
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Failed to get installation token for ${installationId}: ${response.status} ${errText}`,
      );
    }

    const data = (await response.json()) as { token: string; expires_at: string };
    const expiresAt = new Date(data.expires_at).getTime();
    this.tokenCache.set(installationId, { token: data.token, expiresAt });
    return data.token;
  }

  /**
   * Lists all installations of this GitHub App using App JWT.
   * Path 2: GET https://api.github.com/app/installations?per_page=100
   */
  async listAppInstallations(): Promise<
    Array<{ id: number; account: string; targetType: string }>
  > {
    if (!this.isConfigured()) {
      throw new GitHubAppNotConfiguredError('listAppInstallations');
    }

    const jwt = this.generateAppJwt();
    const response = await this.transport.fetch(
      'https://api.github.com/app/installations?per_page=100',
      {
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'TryPatchBay-Engine',
        },
      },
    );

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`Failed to list app installations: ${response.status} ${err}`);
    }

    const data = (await response.json()) as Array<{
      id: number;
      account: { login: string; type?: string };
      target_type?: string;
    }>;

    return data.map((i) => ({
      id: i.id,
      account: i.account.login,
      targetType: i.target_type ?? i.account.type ?? 'User',
    }));
  }

  /**
   * Lists repositories accessible to an installation.
   * Path 3: GET https://api.github.com/installation/repositories?per_page=100
   */
  async listInstallationRepositories(installationId: number): Promise<GitHubRepoInfo[]> {
    if (!this.isConfigured()) {
      throw new GitHubAppNotConfiguredError('listInstallationRepositories');
    }

    const token = await this.getInstallationToken(installationId);
    const response = await this.transport.fetch(
      'https://api.github.com/installation/repositories?per_page=100',
      {
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'TryPatchBay-Engine',
        },
      },
    );

    if (!response.ok) {
      throw new Error(`Failed to list installation repositories: ${response.status}`);
    }

    const data = (await response.json()) as {
      repositories: Array<{
        id: number;
        name: string;
        full_name: string;
        owner: { login: string };
        default_branch: string;
        private: boolean;
        html_url: string;
      }>;
    };

    return data.repositories.map((r) => ({
      id: r.id,
      name: r.name,
      fullName: r.full_name,
      owner: r.owner.login,
      defaultBranch: r.default_branch,
      isPrivate: r.private,
      htmlUrl: r.html_url,
    }));
  }

  /**
   * Fetches file content from a GitHub repository via contents API or public fallback.
   * Path 4: GET https://api.github.com/repos/:owner/:repo/contents/:path
   * Path 5: GET https://raw.githubusercontent.com/:owner/:repo/:branch/:path (public fallback)
   */
  async getRepositoryFileContent(
    owner: string,
    repo: string,
    filePath: string,
    token?: string,
    ref?: string,
  ): Promise<string | null> {
    const url = new URL(`https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`);
    if (ref) url.searchParams.set('ref', ref);

    const headers: Record<string, string> = {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'TryPatchBay-Engine',
    };
    if (token) {
      headers.Authorization = `token ${token}`;
    }

    try {
      const response = await this.transport.fetch(url.toString(), { headers });

      if (response.status === 404) {
        return null;
      }

      if (response.ok) {
        const data = (await response.json()) as { content?: string; encoding?: string };
        if (!data.content) return null;
        if (data.encoding === 'base64') {
          return Buffer.from(data.content, 'base64').toString('utf8');
        }
        return data.content;
      }
    } catch {
      // Fall through to public raw fetch
    }

    // Public fallback to raw.githubusercontent.com for public repositories
    try {
      const targetBranch = ref || 'main';
      const rawRes = await this.transport.fetch(
        `https://raw.githubusercontent.com/${owner}/${repo}/${targetBranch}/${filePath}`,
        { headers: { 'User-Agent': 'TryPatchBay-Engine' } },
      );
      if (rawRes.ok) {
        return await rawRes.text();
      }
    } catch {
      // ignore
    }

    return null;
  }

  /**
   * Lists file paths in a GitHub repository using the Git tree API.
   * Path 6: GET https://api.github.com/repos/:owner/:repo/git/trees/:ref?recursive=1
   */
  async listRepositoryFiles(
    owner: string,
    repo: string,
    token?: string,
    ref = 'HEAD',
  ): Promise<string[]> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'TryPatchBay-Engine',
    };
    if (token) {
      headers.Authorization = `token ${token}`;
    }

    const encodedOwner = encodeURIComponent(owner);
    const encodedRepo = encodeURIComponent(repo);
    const encodedRef = encodeURIComponent(ref);

    const response = await this.transport.fetch(
      `https://api.github.com/repos/${encodedOwner}/${encodedRepo}/git/trees/${encodedRef}?recursive=1`,
      { headers },
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Failed to list repository files for ${owner}/${repo} at ref "${ref}": ${response.status} ${errText}`,
      );
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error(
        `Failed to parse GitHub Git tree response for ${owner}/${repo} at ref "${ref}": malformed JSON`,
      );
    }

    if (
      typeof data !== 'object' ||
      data === null ||
      !('tree' in data) ||
      !Array.isArray((data as { tree?: unknown }).tree)
    ) {
      throw new Error(
        `Malformed Git tree response for ${owner}/${repo} at ref "${ref}": missing or invalid "tree" array`,
      );
    }

    const treeData = data as {
      tree: unknown[];
      truncated?: boolean;
    };

    if (treeData.truncated) {
      throw new RepositoryTreeTruncatedError(owner, repo, ref);
    }

    const validTreeEntryTypes = new Set(['blob', 'tree', 'commit']);
    const blobPaths: string[] = [];

    for (let i = 0; i < treeData.tree.length; i++) {
      const entry = treeData.tree[i];
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new Error(
          `Malformed Git tree entry at index ${i} for ${owner}/${repo} at ref "${ref}": entry must be a non-null object`,
        );
      }

      const { path, type } = entry as { path?: unknown; type?: unknown };

      if (typeof path !== 'string' || path.length === 0) {
        throw new Error(
          `Malformed Git tree entry at index ${i} for ${owner}/${repo} at ref "${ref}": "path" must be a non-empty string`,
        );
      }

      if (typeof type !== 'string' || !validTreeEntryTypes.has(type)) {
        throw new Error(
          `Malformed Git tree entry "${path}" for ${owner}/${repo} at ref "${ref}": invalid entry type "${String(type)}" (expected "blob", "tree", or "commit")`,
        );
      }

      if (type === 'blob') {
        blobPaths.push(path);
      }
    }

    return blobPaths;
  }

  /**
   * Fetches the SHA of the HEAD of a branch.
   * Path 7: GET https://api.github.com/repos/:owner/:repo/commits/:branch
   */
  async getBranchHeadSha(
    owner: string,
    repo: string,
    branch: string,
    token?: string,
  ): Promise<string> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'TryPatchBay-Engine',
    };
    if (token) {
      headers.Authorization = `token ${token}`;
    }

    try {
      const response = await this.transport.fetch(
        `https://api.github.com/repos/${owner}/${repo}/commits/${branch}`,
        { headers },
      );

      if (response.ok) {
        const data = (await response.json()) as { sha?: string };
        if (data.sha) return data.sha;
      }
    } catch {
      // ignore
    }

    throw new Error(`Failed to get ref for branch ${branch} on ${owner}/${repo}`);
  }

  /**
   * Creates a new branch on the remote repository.
   * Path 8: POST https://api.github.com/repos/:owner/:repo/git/refs
   */
  async createBranch(
    owner: string,
    repo: string,
    branch: string,
    baseSha: string,
    token: string,
  ): Promise<void> {
    const response = await this.transport.fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/refs`,
      {
        method: 'POST',
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github.v3+json',
          'Content-Type': 'application/json',
          'User-Agent': 'TryPatchBay-Engine',
        },
        body: JSON.stringify({
          ref: `refs/heads/${branch}`,
          sha: baseSha,
        }),
      },
    );

    if (!response.ok) {
      const err = await response.text();
      // If branch already exists (422), continue safely
      if (response.status !== 422) {
        throw new Error(`Failed to create branch ${branch}: ${response.status} ${err}`);
      }
    }
  }

  /**
   * Apply a unified diff onto baseSha and create a commit on the given branch.
   * Returns the new commit SHA. Refuses empty/no-op patches.
   */
  async commitPatchToBranch(options: {
    owner: string;
    repo: string;
    branch: string;
    baseSha: string;
    unifiedDiff: string;
    message: string;
    token: string;
  }): Promise<{ commitSha: string; files: PatchedFileContent[] }> {
    const { owner, repo, branch, baseSha, unifiedDiff, message, token } = options;
    const paths = listPathsInUnifiedDiff(unifiedDiff);
    if (paths.length === 0) {
      throw new Error('Cannot commit patch: unified diff contains no file paths');
    }

    const baseFiles: Record<string, string> = {};
    for (const filePath of paths) {
      const content = await this.getRepositoryFileContent(owner, repo, filePath, token, baseSha);
      if (content === null) {
        throw new Error(`Cannot commit patch: base file missing at ${baseSha}: ${filePath}`);
      }
      baseFiles[filePath] = content;
    }

    const applied = applyUnifiedDiffToContents(baseFiles, unifiedDiff);
    if (!applied.success) {
      throw new Error(`Cannot commit patch: ${applied.error}`);
    }

    const headers = {
      Authorization: `token ${token}`,
      Accept: 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
      'User-Agent': 'TryPatchBay-Engine',
    };

    const baseCommitRes = await this.transport.fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/commits/${baseSha}`,
      { headers },
    );
    if (!baseCommitRes.ok) {
      throw new Error(`Failed to load base commit ${baseSha}: ${baseCommitRes.status}`);
    }
    const baseCommit = (await baseCommitRes.json()) as { tree: { sha: string }; sha: string };
    if (baseCommit.sha && baseCommit.sha !== baseSha) {
      // Accept abbreviated SHAs from GitHub when full SHA is returned.
    }

    const treeInputs: Array<{ path: string; mode: string; type: string; sha: string }> = [];
    for (const file of applied.files) {
      const blobRes = await this.transport.fetch(
        `https://api.github.com/repos/${owner}/${repo}/git/blobs`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ content: file.content, encoding: 'utf-8' }),
        },
      );
      if (!blobRes.ok) {
        throw new Error(`Failed to create blob for ${file.path}: ${blobRes.status} ${await blobRes.text()}`);
      }
      const blob = (await blobRes.json()) as { sha: string };
      treeInputs.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha });
    }

    const treeRes = await this.transport.fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/trees`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: treeInputs }),
      },
    );
    if (!treeRes.ok) {
      throw new Error(`Failed to create git tree: ${treeRes.status} ${await treeRes.text()}`);
    }
    const tree = (await treeRes.json()) as { sha: string };

    const commitRes = await this.transport.fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/commits`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message,
          tree: tree.sha,
          parents: [baseSha],
        }),
      },
    );
    if (!commitRes.ok) {
      throw new Error(`Failed to create git commit: ${commitRes.status} ${await commitRes.text()}`);
    }
    const commit = (await commitRes.json()) as { sha: string };

    // GitHub ref paths keep `/` separators unencoded (e.g. heads/patchversion/pkg-1.0.0).
    const refRes = await this.transport.fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${branch}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ sha: commit.sha, force: false }),
      },
    );
    if (!refRes.ok) {
      throw new Error(`Failed to update branch ${branch} to patch commit: ${refRes.status} ${await refRes.text()}`);
    }

    return { commitSha: commit.sha, files: applied.files };
  }

  /**
   * Finds existing Pull Requests by head branch name with typed completeness.
   * S5.3 remediation: never maps API errors to an empty complete list.
   * Empty GET must never prove that an ambiguous create did not happen (S5.4).
   * Paginated: follows Link rel=next up to PULL_REQUEST_LOOKUP_MAX_PAGES.
   */
  async findPullRequestsByBranch(
    owner: string,
    repo: string,
    headBranch: string,
    token: string,
  ): Promise<PullRequestLookupResult> {
    const prKey = `${owner}/${repo}#${headBranch}`;
    const forced = this.mockPullRequestLookupResults.get(prKey);
    if (forced) {
      return { ...forced, candidates: [...forced.candidates] } as PullRequestLookupResult;
    }
    const mockMulti = this.mockPullRequestLists.get(prKey);
    if (mockMulti) {
      return { status: 'complete', candidates: [...mockMulti], pagesFetched: 1 };
    }
    if (this.mockPullRequests.has(prKey)) {
      return {
        status: 'complete',
        candidates: [this.mockPullRequests.get(prKey)!],
        pagesFetched: 1,
      };
    }

    const mapPull = (match: {
      number: number;
      url: string;
      html_url: string;
      head: { sha: string; ref: string };
      base?: { ref: string };
      title: string;
      body: string;
      state: 'open' | 'closed';
      draft?: boolean;
    }): CreatedPullRequest => ({
      number: match.number,
      url: match.url,
      htmlUrl: match.html_url,
      branch: match.head.ref,
      baseBranch: match.base?.ref,
      commitSha: match.head.sha,
      title: match.title,
      body: match.body ?? '',
      state: match.state,
      isDraft: match.draft ?? false,
    });

    const primaryHead = `${owner}:${headBranch}`;
    const primary = await this.listPullRequestsPaginated(
      owner,
      repo,
      primaryHead,
      token,
      mapPull,
    );
    if (primary.status === 'failed' || primary.status === 'incomplete') {
      return primary;
    }
    if (primary.candidates.length > 0) {
      return primary;
    }

    // Fallback head format only after a successful empty primary lookup.
    const fallback = await this.listPullRequestsPaginated(
      owner,
      repo,
      headBranch,
      token,
      mapPull,
    );
    return fallback;
  }

  private async listPullRequestsPaginated(
    owner: string,
    repo: string,
    headParam: string,
    token: string,
    mapPull: (raw: {
      number: number;
      url: string;
      html_url: string;
      head: { sha: string; ref: string };
      base?: { ref: string };
      title: string;
      body: string;
      state: 'open' | 'closed';
      draft?: boolean;
    }) => CreatedPullRequest,
  ): Promise<PullRequestLookupResult> {
    const collected: CreatedPullRequest[] = [];
    const seenNumbers = new Set<number>();
    const seenPageUrls = new Set<string>();
    let pagesFetched = 0;
    let nextUrl: string | null =
      `https://api.github.com/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(
        headParam,
      )}&state=all&per_page=${PULL_REQUEST_LOOKUP_PER_PAGE}&page=1`;

    try {
      while (nextUrl) {
        if (seenPageUrls.has(nextUrl)) {
          return {
            status: 'incomplete',
            reason: 'pagination_error',
            candidates: collected,
            pagesFetched,
            detail: 'Repeated pagination URL detected; refusing truncated candidate set',
          };
        }
        seenPageUrls.add(nextUrl);

        if (pagesFetched >= PULL_REQUEST_LOOKUP_MAX_PAGES) {
          return {
            status: 'incomplete',
            reason: 'pagination_limit',
            candidates: collected,
            pagesFetched,
            detail: `Pull request lookup exceeded safety limit of ${PULL_REQUEST_LOOKUP_MAX_PAGES} pages`,
          };
        }

        let res: Response;
        try {
          res = await this.transport.fetch(nextUrl, {
            headers: {
              Authorization: `token ${token}`,
              Accept: 'application/vnd.github.v3+json',
              'User-Agent': 'TryPatchBay-Engine',
            },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const reason: PullRequestLookupFailureReason = /timeout|timed out|AbortError/i.test(msg)
            ? 'timeout'
            : 'network';
          return {
            status: 'failed',
            reason,
            detail: `GitHub PR lookup ${reason}: ${msg}`,
            candidates: [],
            pagesFetched,
          };
        }

        pagesFetched += 1;

        if (!res.ok) {
          const bodyText = await res.text().catch(() => '');
          let reason: PullRequestLookupFailureReason = 'http_error';
          if (res.status === 401 || res.status === 403) reason = 'auth';
          else if (res.status === 429) reason = 'rate_limit';
          else if (res.status >= 500) reason = 'http_error';
          return {
            status: 'failed',
            reason,
            statusCode: res.status,
            detail: `GitHub PR lookup failed with ${res.status}: ${bodyText.slice(0, 500)}`,
            candidates: [],
            pagesFetched,
          };
        }

        let pulls: unknown;
        try {
          pulls = await res.json();
        } catch {
          return {
            status: 'incomplete',
            reason: 'malformed',
            candidates: collected,
            pagesFetched,
            detail: 'GitHub PR lookup returned non-JSON body',
          };
        }

        if (!Array.isArray(pulls)) {
          return {
            status: 'incomplete',
            reason: 'malformed',
            candidates: collected,
            pagesFetched,
            detail: 'GitHub PR lookup returned a non-array payload',
          };
        }

        for (const raw of pulls) {
          const match = raw as {
            number?: number;
            url?: string;
            html_url?: string;
            head?: { sha?: string; ref?: string };
            base?: { ref?: string };
            title?: string;
            body?: string;
            state?: 'open' | 'closed';
            draft?: boolean;
          };
          if (
            typeof match.number !== 'number' ||
            !match.url ||
            !match.html_url ||
            !match.head?.sha ||
            !match.head?.ref ||
            !match.title ||
            (match.state !== 'open' && match.state !== 'closed')
          ) {
            return {
              status: 'incomplete',
              reason: 'malformed',
              candidates: collected,
              pagesFetched,
              detail: 'GitHub PR lookup page contained a malformed pull object',
            };
          }
          if (seenNumbers.has(match.number)) {
            continue;
          }
          seenNumbers.add(match.number);
          collected.push(
            mapPull({
              number: match.number,
              url: match.url,
              html_url: match.html_url,
              head: { sha: match.head.sha, ref: match.head.ref },
              base: match.base?.ref ? { ref: match.base.ref } : undefined,
              title: match.title,
              body: match.body ?? '',
              state: match.state,
              draft: match.draft,
            }),
          );
        }

        const linkHeader =
          typeof (res as { headers?: { get?: (n: string) => string | null } }).headers?.get ===
          'function'
            ? (res as { headers: { get: (n: string) => string | null } }).headers.get('link') ||
              (res as { headers: { get: (n: string) => string | null } }).headers.get('Link')
            : null;
        // Link rel=next is authoritative; do not stop early solely because a page is empty.
        nextUrl = parseGitHubNextLink(linkHeader);
      }

      return { status: 'complete', candidates: collected, pagesFetched: Math.max(pagesFetched, 1) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        status: 'failed',
        reason: 'network',
        detail: `GitHub PR lookup failed: ${msg}`,
        candidates: [],
        pagesFetched,
      };
    }
  }

  /**
   * @deprecated Prefer typed findPullRequestsByBranch + selectAdoptablePr.
   * Returns null on empty complete lookup; throws on failed/incomplete lookup.
   * Never silently returns a first-match after API failure.
   */
  async findPullRequestByBranch(
    owner: string,
    repo: string,
    headBranch: string,
    token: string,
  ): Promise<CreatedPullRequest | null> {
    const lookup = await this.findPullRequestsByBranch(owner, repo, headBranch, token);
    if (lookup.status === 'failed' || lookup.status === 'incomplete') {
      throw new GitHubPullRequestLookupError(
        lookup.reason,
        lookup.detail,
        lookup.status === 'failed' ? lookup.statusCode : undefined,
      );
    }
    return lookup.candidates[0] ?? null;
  }

  /**
   * Explicit test fixture helper: Registers a mock pull request for isolated integration tests.
   */
  registerMockPullRequest(
    owner: string,
    repo: string,
    headBranch: string,
    pr: CreatedPullRequest,
  ): void {
    const prKey = `${owner}/${repo}#${headBranch}`;
    this.mockPullRequests.set(prKey, pr);
  }

  /**
   * Explicit test fixture helper: Registers multiple mock PRs for the same head branch.
   */
  registerMockPullRequests(
    owner: string,
    repo: string,
    headBranch: string,
    prs: CreatedPullRequest[],
  ): void {
    const prKey = `${owner}/${repo}#${headBranch}`;
    this.mockPullRequestLists.set(prKey, [...prs]);
    if (prs.length > 0) {
      this.mockPullRequests.set(prKey, prs[0]);
    }
  }

  /** Test fixture: force a typed lookup result (failed/incomplete/complete). */
  registerMockPullRequestLookupResult(
    owner: string,
    repo: string,
    headBranch: string,
    result: PullRequestLookupResult,
  ): void {
    const prKey = `${owner}/${repo}#${headBranch}`;
    this.mockPullRequestLookupResults.set(prKey, result);
  }

  /**
   * Creates a genuine Pull Request on GitHub.
   * Path 11: POST https://api.github.com/repos/:owner/:repo/pulls
   *
   * On 422 "already exists": never returns the first branch match.
   * Requires identityContext and adopts only via selectAdoptablePr against a complete lookup.
   */
  /** Test helper: force createPullRequest through HTTP transport (enables 422 recovery tests). */
  forceHttpCreatePullRequest(owner: string, repo: string, headBranch: string): void {
    this.mockCreatePullRequestForceHttp.add(`${owner}/${repo}#${headBranch}`);
  }

  async createPullRequest(
    owner: string,
    repo: string,
    title: string,
    body: string,
    headBranch: string,
    baseBranch: string,
    token: string,
    identityContext?: CreatePullRequestIdentityContext,
  ): Promise<CreatedPullRequest> {
    const prKey = `${owner}/${repo}#${headBranch}`;
    if (this.mockPullRequests.has(prKey) && !this.mockCreatePullRequestForceHttp.has(prKey)) {
      return this.mockPullRequests.get(prKey)!;
    }

    const response = await this.transport.fetch(
      `https://api.github.com/repos/${owner}/${repo}/pulls`,
      {
        method: 'POST',
        headers: {
          Authorization: `token ${token}`,
          Accept: 'application/vnd.github.v3+json',
          'Content-Type': 'application/json',
          'User-Agent': 'TryPatchBay-Engine',
        },
        body: JSON.stringify({
          title,
          body,
          head: headBranch,
          base: baseBranch,
          draft: true,
        }),
      },
    );

    if (!response.ok) {
      const err = await response.text();
      if (
        response.status === 422 &&
        (err.includes('already exists') || err.includes('A pull request already exists'))
      ) {
        if (!identityContext || !identityContext.expectedCommitSha) {
          throw new PrIdentityMismatchError(
            'missing_expected_sha',
            'Refusing 422 PR adoption without trusted identity context and persisted expectedCommitSha',
          );
        }

        const lookup = await this.findPullRequestsByBranch(owner, repo, headBranch, token);
        if (lookup.status === 'failed') {
          throw new GitHubPullRequestLookupError(lookup.reason, lookup.detail, lookup.statusCode);
        }
        if (lookup.status === 'incomplete') {
          throw new GitHubPullRequestLookupError(lookup.reason, lookup.detail);
        }

        const adoption = selectAdoptablePr(lookup.candidates, {
          expectedTenantId: identityContext.expectedTenantId,
          expectedPatchId: identityContext.expectedPatchId,
          expectedBranch: identityContext.expectedBranch,
          expectedBaseBranch: identityContext.expectedBaseBranch,
          expectedCommitSha: identityContext.expectedCommitSha,
          expectedRepositoryFullName: identityContext.expectedRepositoryFullName,
          expectedGithubInstallationId: identityContext.expectedGithubInstallationId,
          observedGithubInstallationId: identityContext.observedGithubInstallationId,
          candidateRepositoryFullName: `${owner}/${repo}`,
          requireProductionMetadata: identityContext.requireProductionMetadata,
        });
        if (!adoption.ok) {
          throw new PrIdentityMismatchError(adoption.reason, adoption.detail);
        }
        return { ...adoption.pr, adoptedAfterCreateConflict: true };
      }
      throw new Error(`GitHub PR creation failed with ${response.status}: ${err}`);
    }

    const data = (await response.json()) as {
      number: number;
      url: string;
      html_url: string;
      head: { sha: string; ref: string };
      base?: { ref: string };
      title: string;
      body: string;
      state: 'open' | 'closed';
      draft?: boolean;
    };

    return {
      number: data.number,
      url: data.url,
      htmlUrl: data.html_url,
      branch: data.head.ref,
      baseBranch: data.base?.ref,
      commitSha: data.head.sha,
      title: data.title,
      body: data.body,
      state: data.state,
      isDraft: data.draft ?? true,
    };
  }

  /**
   * Verifies an incoming webhook HMAC signature.
   */
  async createComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string,
    token: string,
  ): Promise<{ id: number; htmlUrl: string }> {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`;
    const res = await this.transport.fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'TryPatchBay-App/1.0',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Failed to create comment on ${owner}/${repo} #${issueNumber}: HTTP ${res.status} ${errText}`);
    }

    const data = (await res.json()) as { id: number; html_url: string };
    return { id: data.id, htmlUrl: data.html_url };
  }


  /**
   * Fetches a single GitHub App installation by ID.
   * Path: GET https://api.github.com/app/installations/:id
   * Returns null if the installation is not found (404).
   */
  async getAppInstallation(
    installationId: number,
  ): Promise<{ id: number; suspended: boolean } | null> {
    if (!this.isConfigured()) {
      throw new GitHubAppNotConfiguredError('getAppInstallation');
    }

    const jwt = this.generateAppJwt();
    const response = await this.transport.fetch(
      `https://api.github.com/app/installations/${installationId}`,
      {
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'TryPatchBay-Engine',
        },
      },
    );

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Failed to get installation ${installationId}: ${response.status} ${errText}`,
      );
    }

    const data = (await response.json()) as {
      id: number;
      suspended_at?: string | null;
    };

    return {
      id: data.id,
      suspended: Boolean(data.suspended_at),
    };
  }

  /**
   * Fetches installation access details including scoped permissions.
   * Path: GET https://api.github.com/app/installations/:id (includes permissions)
   */
  async getInstallationAccess(
    installationId: number,
  ): Promise<{ id: number; permissions: Record<string, string> }> {
    if (!this.isConfigured()) {
      throw new GitHubAppNotConfiguredError('getInstallationAccess');
    }

    const jwt = this.generateAppJwt();
    const response = await this.transport.fetch(
      `https://api.github.com/app/installations/${installationId}`,
      {
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'TryPatchBay-Engine',
        },
      },
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Failed to get installation access for ${installationId}: ${response.status} ${errText}`,
      );
    }

    const data = (await response.json()) as {
      id: number;
      permissions?: Record<string, string>;
    };

    return {
      id: data.id,
      permissions: data.permissions ?? {},
    };
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
    const secret = this.config?.webhookSecret;
    return verifyGitHubWebhookSignature(rawBody, signature, secret).valid;
  }
}

/** Parse GitHub Link header for rel="next". */
export function parseGitHubNextLink(linkHeader: string | null | undefined): string | null {
  if (!linkHeader) return null;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}
