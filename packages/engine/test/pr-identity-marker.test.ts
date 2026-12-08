import {
  generatePrIdentityMarker,
  parsePrIdentityMarkers,
  embedPrIdentityMarker,
  verifyCandidatePrIdentity,
  selectAdoptablePr,
  PrIdentityMismatchError,
} from '../src/pr-bot/identity-marker';
import type { CreatedPullRequest } from '../src/github/client';

function candidate(overrides: Partial<CreatedPullRequest> = {}): CreatedPullRequest {
  return {
    number: 7,
    url: 'https://api.github.com/repos/acme/app/pulls/7',
    htmlUrl: 'https://github.com/acme/app/pull/7',
    branch: 'patchversion/lodash-2.0.0',
    baseBranch: 'main',
    commitSha: 'abc123expected',
    title: 'fix',
    body: embedPrIdentityMarker('hello', 'ten_a', 'patch_a'),
    state: 'open',
    isDraft: true,
    ...overrides,
  };
}

describe('S5.3 PR identity marker', () => {
  test('generate + parse round-trip', () => {
    const marker = generatePrIdentityMarker('ten_a', 'patch_a');
    expect(marker).toBe('<!-- trypatchbay:v1:tenant:ten_a:patch:patch_a -->');
    const body = embedPrIdentityMarker('Prepared PR text', 'ten_a', 'patch_a');
    expect(body).toContain(marker);
    expect(parsePrIdentityMarkers(body)).toEqual({ tenantId: 'ten_a', patchId: 'patch_a' });
  });

  test('missing marker / legacy PR returns null', () => {
    expect(parsePrIdentityMarkers('legacy body without marker')).toBeNull();
    expect(parsePrIdentityMarkers('')).toBeNull();
    expect(parsePrIdentityMarkers(null)).toBeNull();
  });

  test('malformed marker is rejected', () => {
    expect(() => parsePrIdentityMarkers('<!-- trypatchbay:v1:tenant:ten_a -->')).toThrow(
      PrIdentityMismatchError,
    );
    expect(() =>
      parsePrIdentityMarkers('<!-- trypatchbay:v1:tenant:ten_a:patch:patch_a-->'),
    ).toThrow(PrIdentityMismatchError);
  });

  test('conflicting copied markers are rejected', () => {
    const body = [
      generatePrIdentityMarker('ten_a', 'patch_a'),
      generatePrIdentityMarker('ten_b', 'patch_b'),
    ].join('\n');
    expect(() => parsePrIdentityMarkers(body)).toThrow(/conflicting/i);
  });

  test('duplicate identical markers still parse', () => {
    const m = generatePrIdentityMarker('ten_a', 'patch_a');
    expect(parsePrIdentityMarkers(`${m}\n${m}`)).toEqual({
      tenantId: 'ten_a',
      patchId: 'patch_a',
    });
  });

  test('tenant mismatch', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_expected',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidate: candidate(),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('tenant_mismatch');
  });

  test('patch mismatch', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_other',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidate: candidate(),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('patch_mismatch');
  });

  test('wrong repository', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidate: candidate(),
      candidateRepositoryFullName: 'other/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('repository_mismatch');
  });

  test('wrong installation', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      expectedGithubInstallationId: 11,
      observedGithubInstallationId: 99,
      candidate: candidate(),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('installation_mismatch');
  });

  test('wrong source branch', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidate: candidate({ branch: 'someone-else/branch' }),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('branch_mismatch');
  });

  test('wrong base branch', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidate: candidate({ baseBranch: 'develop' }),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('base_branch_mismatch');
  });

  test('wrong observed head SHA', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidate: candidate({ commitSha: 'wrong_sha' }),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('head_sha_mismatch');
  });

  test('missing expected SHA', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: undefined,
      expectedRepositoryFullName: 'acme/app',
      candidate: candidate(),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('missing_expected_sha');
  });

  test('missing marker never auto-adopts', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidate: candidate({ body: 'legacy unmarked PR' }),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('missing_marker');
  });

  test('correct marker + exact SHA + repository identity permits adoption', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      expectedGithubInstallationId: 99,
      observedGithubInstallationId: 99,
      candidate: candidate(),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(true);
    expect(result.parsed).toEqual({ tenantId: 'ten_a', patchId: 'patch_a' });
  });

  test('multiple candidates refuse adoption even if one would match', () => {
    const good = candidate({ number: 1 });
    const other = candidate({
      number: 2,
      body: embedPrIdentityMarker('other', 'ten_x', 'patch_x'),
      commitSha: 'other_sha',
    });
    const selected = selectAdoptablePr([good, other], {
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidateRepositoryFullName: 'acme/app',
    });
    expect(selected.ok).toBe(false);
    if (!selected.ok) expect(selected.reason).toBe('multiple_candidates');
  });

  test('selectAdoptablePr adopts single matching candidate', () => {
    const selected = selectAdoptablePr([candidate()], {
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      candidateRepositoryFullName: 'acme/app',
    });
    expect(selected.ok).toBe(true);
    if (selected.ok) expect(selected.pr.number).toBe(7);
  });

  test('production metadata: missing installation fails closed', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      requireProductionMetadata: true,
      expectedGithubInstallationId: null,
      observedGithubInstallationId: 1,
      candidate: candidate(),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('missing_installation');
  });

  test('production metadata: missing base branch fails closed', () => {
    const result = verifyCandidatePrIdentity({
      expectedTenantId: 'ten_a',
      expectedPatchId: 'patch_a',
      expectedBranch: 'patchversion/lodash-2.0.0',
      expectedBaseBranch: 'main',
      expectedCommitSha: 'abc123expected',
      expectedRepositoryFullName: 'acme/app',
      requireProductionMetadata: true,
      expectedGithubInstallationId: 1,
      observedGithubInstallationId: 1,
      candidate: candidate({ baseBranch: undefined }),
      candidateRepositoryFullName: 'acme/app',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('missing_base_branch');
  });
});
