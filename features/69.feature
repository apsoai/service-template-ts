@issue-69
Feature: Support Node 22 and Node 24 in template configuration and CI
  As a developer who scaffolds an Apso TypeScript service with apsoai/cli
  I want .nvmrc to pin Node 22 and CI to test Node 22.x and 24.x
  So that the template matches the Node versions that the CLI supports

  @e2e @smoke @positive
  Scenario: [69.1] Pin Node 22 in .nvmrc
    When I read ".nvmrc" in the repo root
    Then the trimmed content of ".nvmrc" is "22"

  @e2e @critical @positive
  Scenario: [69.2] Set the CI Node matrix to 22.x and 24.x
    When I read ".github/workflows/ci.yml" in the repo root
    Then the "node-version" list under "jobs.build.strategy.matrix" is ["22.x", "24.x"]
    And the "actions/setup-node" step uses "${{ matrix.node-version }}"

  @e2e @critical @positive
  Scenario: [69.3] Pass the CI workflow on Node 22.x and Node 24.x
    When the "CI/CD" workflow executes on GitHub Actions
    Then job "build (22.x)" completes with conclusion "success"
    And job "build (24.x)" completes with conclusion "success"

  @e2e @critical @negative
  Scenario: [69.4] Omit Node 18 and Node 20 from .nvmrc and the CI matrix
    When I read ".nvmrc" and ".github/workflows/ci.yml" in the repo root
    Then ".nvmrc" does not contain "lts/hydrogen"
    And ".nvmrc" does not contain "18"
    And ".nvmrc" does not contain "20"
    And the "node-version" list under "jobs.build.strategy.matrix" does not include "18" or "18.x"
    And the "node-version" list under "jobs.build.strategy.matrix" does not include "20" or "20.x"

  @e2e @regression @edge-case
  Scenario: [69.5] Keep engines.node at ">=22" if package.json defines it
    When I parse "package.json" in the repo root as JSON
    Then either "engines.node" is absent or "engines.node" is ">=22"
