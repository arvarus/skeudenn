// Conventional Commits, checked on pull request titles (.github/workflows/pr-title.yml).
// See CONTRIBUTING.md for the types and how they show up in the changelog.
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // config-conventional's list minus sentence-case: Dependabot always capitalizes
    // "Bump" ("ci(deps): Bump the github-actions group …") and its titles can't be configured.
    'subject-case': [2, 'never', ['start-case', 'pascal-case', 'upper-case']],
  },
};
