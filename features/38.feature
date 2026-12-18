@issue-38
Feature: Lambda init bootstrap via ESM entrypoint
  As a service operator running on AWS Lambda
  I want NestJS to bootstrap during Lambda module initialization via an ESM entrypoint
  So that warm instances handle their first request without paying Nest cold-start latency

  @api @smoke @positive
  Scenario: [38.1] Initialize and cache the Nest serverless-express server via bootstrap
    Given the lambda module has no cached server
    When I call bootstrap from "src/lambda"
    Then NestFactory.create is called once with AppModule and options bufferLogs true and abortOnError false
    And useApsoLogging is called once with the Nest app before awaiting configureNestApp and nestApp.init
    And serverlessExpress is called once with the Nest HTTP adapter instance
    And bootstrap resolves to the created serverless-express server
    And calling bootstrap a second time returns the same server instance without calling NestFactory.create again

  @api @critical @positive
  Scenario: [38.2] Reuse the cached server in handler without re-initializing Nest
    Given bootstrap from "src/lambda" has already initialized and cached the server
    When I invoke handler with an API Gateway event and Lambda context
    Then NestFactory.create is not called again
    And the cached serverless-express server is invoked once with the event and context
    And handler returns the response from the cached server

  @api @critical @edge-case
  Scenario: [38.3] Deduplicate concurrent bootstrap calls so Nest initializes only once
    Given the lambda module has no cached server and NestFactory.create is pending
    When I call bootstrap twice concurrently before initialization finishes
    Then NestFactory.create and serverlessExpress are each called only once
    And both concurrent bootstrap calls resolve to the same cached server instance

  @api @critical @negative
  Scenario: [38.4] Reject bootstrap without caching a server when Nest initialization fails
    Given the lambda module has no cached server and initialization rejects with error "Database connection failed" after NestFactory.create returns a Nest app
    When I call bootstrap from "src/lambda"
    Then bootstrap rejects with error "Database connection failed"
    And nestApp.close is called for best-effort cleanup without masking the original error
    And no server or failed promise is cached
    And a subsequent bootstrap call attempts Nest initialization again and succeeds when initialization resolves

  @e2e @smoke @positive
  Scenario: [38.5] Await bootstrap during lambda-entry.mjs ESM load before handler is invoked
    Given "src/lambda-entry.mjs" imports bootstrap and handler from "./lambda.js" and awaits bootstrap at top level
    And "./lambda.js" resolves bootstrap asynchronously after marking initialization complete
    When Node.js loads "lambda-entry.mjs" as an ES module
    Then the ESM import does not resolve until bootstrap has completed
    And invoking the exported handler runs after bootstrap completed and returns the delegated handler response

  @e2e @critical @negative
  Scenario: [38.6] Fail lambda-entry.mjs ESM load when top-level bootstrap rejects
    Given "src/lambda-entry.mjs" awaits bootstrap from "./lambda.js" at top level
    And "./lambda.js" rejects bootstrap with error "Init boot failed"
    When Node.js loads "lambda-entry.mjs" as an ES module
    Then the ESM import rejects with error "Init boot failed"
    And handler from "./lambda.js" is not invoked

  @e2e @smoke @positive
  Scenario: [38.7] Emit dist/lambda-entry.mjs during npm run build
    Given "nest-cli.json" includes "lambda-entry.mjs" in compilerOptions assets
    When I run "npm run build"
    Then "dist/lambda-entry.mjs" and "dist/lambda.js" exist and "dist/lambda-entry.mjs" matches "src/lambda-entry.mjs"
    And loading "dist/lambda-entry.mjs" as an ES module with DATABASE_TYPE "none" and APSO_TELEMETRY "off" exports handler and returns status 200 on GET "/health"

  @api @critical @positive
  Scenario: [38.8] Initialize once and reuse server when handler is invoked without prior bootstrap
    Given the lambda module has no cached server and bootstrap has not been called
    When I invoke handler twice sequentially with API Gateway events and Lambda contexts
    Then NestFactory.create and serverlessExpress are each called only once
    And both handler invocations execute against the same cached server and return its responses
