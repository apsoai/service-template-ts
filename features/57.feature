@issue-57
Feature: Type check covers src and test without a rootDir error
  As a developer of an Apso TypeScript service
  I want ./node_modules/.bin/tsc --noEmit to pass on a clean checkout
  So that the factory and CI checks report real type errors only

  @e2e @critical @positive
  Scenario: [57.1] Type check includes the e2e test without TS6059
    When I run "./node_modules/.bin/tsc --noEmit --listFiles -p tsconfig.json" in the repo root
    Then the command exits with code 0
    And the output does not contain "TS6059"
    And the listed files include "test/app.e2e-spec.ts"
    And the listed files include "src/main.ts"

  @e2e @critical @positive
  Scenario: [57.2] Nest build keeps main.js at the top of dist
    When I run "npm run build" in the repo root
    Then the command exits with code 0
    And the file "dist/main.js" exists
    And the path "dist/src" does not exist

  @e2e @regression @negative
  Scenario: [57.3] Nest build output contains no test files
    When I run "npm run build" in the repo root
    Then the command exits with code 0
    And the path "dist/test" does not exist
    And no file under "dist" has a name ending in "spec.js"
