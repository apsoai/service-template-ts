@issue-85
Feature: Use Apso storage from a generated TypeScript service
  As a developer of a generated TypeScript service
  I want the service to sign the application token that the storage contract accepts
  So that a user of one tenant can read authorized files of that tenant only

  Background:
    Given the test creates an ES256 key pair at run time
    And SERVICE_ID is "10", APSO_SERVICE_ID is "stack-abc123" and APSO_ENVIRONMENT is "staging"
    And APSO_STORAGE_SIGNING_KEY has the PKCS#8 PEM private key

  @e2e @smoke @positive
  Scenario: [85.1] Generate and start a service with a declared storage bucket
    Given a temporary copy of the template has entity "Note" and storage bucket "documents" in ".apsorc"
    When I run "apso generate", "npm install" and "npm run build" in that directory
    Then each command exits with status 0
    When I start "node dist/main.js" in that directory with DATABASE_TYPE "pglite" and DATABASE_SYNC "true"
    Then GET "/health" returns status 200 with text "I am up!"

  @e2e @critical @positive
  Scenario: [85.2] Generate and start a service without a storage declaration
    Given a temporary copy of the template has entity "Note" and no "storage" key in ".apsorc"
    And APSO_STORAGE_SIGNING_KEY is not set
    When I run "apso generate" and "npm run build" in that directory
    Then each command exits with status 0
    When I start "node dist/main.js" in that directory with DATABASE_TYPE "pglite" and DATABASE_SYNC "true"
    Then GET "/health" returns status 200 with text "I am up!"
    And ".apsorc" has no "storage" key

  @e2e @critical @positive
  Scenario: [85.3] Read an authorized file with a token from the generated service
    Given the local contract check holds a file with bytes "test" for tenant "tenant-a" of service 10 in environment "staging"
    And the built signer of the generated service signs a token for subject "u1" and tenant "tenant-a"
    When the application downloads the file of tenant "tenant-a" with that token
    Then the response status is 200
    And the response bytes equal "test"

  @e2e @critical @negative @security
  Scenario: [85.4] Refuse a token of another tenant
    Given the local contract check holds a file with bytes "test" for tenant "tenant-a" of service 10 in environment "staging"
    And the built signer of the generated service signs a token for subject "u2" and tenant "tenant-b"
    When the application downloads the file of tenant "tenant-a" with that token
    Then the response status is 404
    And the error says "Storage target not found"

  @e2e @critical @negative @security
  Scenario: [85.5] Refuse an expired token
    Given the built signer of the generated service signs a token for subject "u1" and tenant "tenant-a"
    And the clock of the local contract check is 301 seconds after the "iat" claim of the token
    When the application downloads the file of tenant "tenant-a" with that token
    Then the response status is 401
    And the error says "Authentication required"

  @e2e @critical @negative @security
  Scenario: [85.6] Keep provider keys and the signing key out of the generated files
    Given R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and APSO_STORAGE_SIGNING_KEY have unique test values
    When I run "apso generate" and "npm run build" for the first time in a directory with bucket "documents"
    Then no file in "src", "dist", ".apso", ".apsorc", "package.json" or a file with prefix ".env" contains one of the test values
    And no file in that list contains the base64 text of the private key
    And no file in that list contains "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY" or a PEM private key

  @e2e @regression @edge-case
  Scenario: [85.7] Keep the storage declaration and the signer after a second generation and build
    Given a separate generated directory with bucket "documents" has a new field "body" on entity "Note" in ".apsorc"
    And the test records the bytes of ".apsorc" and "src/extensions/storage/storage-token.ts"
    When I run "apso generate" and "npm run build" in that directory
    Then each command exits with status 0
    And ".apsorc" and "src/extensions/storage/storage-token.ts" have the recorded bytes
    When I start "node dist/main.js" in that directory with DATABASE_TYPE "pglite" and DATABASE_SYNC "true"
    Then GET "/health" returns status 200 with text "I am up!"
    And POST "/Notes" with title "First" and body "Text" returns status 201
    When the built signer signs a token for subject "u1" and tenant "tenant-a"
    And the application downloads the file of tenant "tenant-a" with that token
    Then the response status is 200

  @api @critical @positive
  Scenario: [85.8] Sign a token with the claims of the storage contract
    When I call createStorageToken with subject "u1" and tenantId "tenant-a"
    Then the public key verifies the token with algorithm "ES256"
    And "iss" is "apso:service:10:staging" and "aud" is "apso-storage"
    And "serviceId" is the string "10" and "environmentId" is "staging"
    And "sub" is "u1" and "tenantId" is "tenant-a"
    And "exp" is 300 seconds after "iat"

  @api @critical @negative
  Scenario Outline: [85.9] Refuse to sign when the platform configuration is absent or not valid
    Given <variable> has the value "<value>"
    When I call createStorageToken with subject "u1" and tenantId "tenant-a"
    Then the call rejects with an error that names "<variable>"
    And the error has no "cause" and its text does not contain the value or the private key

    Examples:
      | variable                 | value        |
      | APSO_STORAGE_SIGNING_KEY |              |
      | APSO_STORAGE_SIGNING_KEY | not-a-key    |
      | APSO_STORAGE_SIGNING_KEY | P-384 key    |
      | SERVICE_ID               |              |
      | SERVICE_ID               | stack-abc123 |
      | APSO_ENVIRONMENT         |              |
      | APSO_ENVIRONMENT         | staging:x    |

  @api @critical @negative @security @edge-case
  Scenario: [85.10] Refuse to sign for a subject or tenant that is not valid
    When I call createStorageToken with tenantId undefined, "", "a/b" and a string of 129 characters separately
    Then each call rejects with an error that names "tenantId"
    When I call createStorageToken with subject undefined, "" and " " separately
    Then each call rejects with an error that names "subject"
