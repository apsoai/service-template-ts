@issue-63
Feature: Boot the TypeScript template as a REST or a GraphQL service
  As a developer who scaffolds an Apso TypeScript service
  I want the entry files to load the app module that matches the "apiType" in .apsorc
  So that a GraphQL scaffold starts and a REST scaffold behaves as it does now

  @api @smoke @positive
  Scenario: [63.1] A REST service starts from the REST app module by default
    Given the ".apsorc" file has no "apiType" key
    When the app boots through "loadAppModule" and "configureNestApp" with DATABASE_TYPE "pglite"
    Then the loaded module file is "./app.module.rest"
    And the module "./app.module.graphql" is not loaded
    And GET "/health" returns status 200 with body "I am up!"
    And POST "/graphql" returns status 404

  @api @critical @positive
  Scenario: [63.2] A GraphQL service starts and serves the /graphql endpoint
    Given the ".apsorc" file has "apiType" "graphql"
    When the app boots through "loadAppModule" and "configureNestApp" with DATABASE_TYPE "pglite"
    And I POST "/graphql" with query "{ health }"
    Then the response status is 200
    And the response field "data.health" is "ok"
    And GET "/health" returns status 200 with body "I am up!"

  @api @critical @positive
  Scenario Outline: [63.3] The Lambda handler loads the app module that matches apiType
    Given the ".apsorc" file has "apiType" "<apiType>"
    When the Lambda "bootstrap" function runs
    Then NestFactory.create receives the AppModule from "<module>"
    And the module "<other>" is not loaded

    Examples:
      | apiType   | module                | other                 |
      | GraphQL   | ./app.module.graphql  | ./app.module.rest     |
      |  graphql  | ./app.module.graphql  | ./app.module.rest     |
      | Rest      | ./app.module.rest     | ./app.module.graphql  |

  @api @regression @negative
  Scenario Outline: [63.4] Startup fails with a clear error when apiType is not rest or graphql
    Given the ".apsorc" file contains <json>
    When "loadAppModule" runs
    Then it throws an error with message 'Unsupported apiType <shown> in .apsorc. Use "rest" or "graphql".'
    And neither "./app.module.rest" nor "./app.module.graphql" is loaded

    Examples:
      | json                  | shown  |
      | {"apiType": "soap"}   | "soap" |
      | {"apiType": ""}       | ""     |
      | {"apiType": null}     | null   |
      | {"apiType": 123}      | 123    |

  @api @regression @security
  Scenario: [63.5] The GraphQL context gives guards the request
    Given the ".apsorc" file has "apiType" "graphql"
    And a test resolver has query "secret" behind a test guard
    And the test guard reads "req" from GqlExecutionContext and requires header "x-api-key" "test-key"
    When I POST "/graphql" with query "{ secret }" and no "x-api-key" header
    Then the response field "errors[0].message" is "Forbidden resource"
    And the response field "data" is null
    When I POST "/graphql" with query "{ secret }" and header "x-api-key" "test-key"
    Then the response field "data.secret" is "ok"

  @e2e @regression @positive
  Scenario: [63.6] A clean install resolves the GraphQL packages without peer dependency errors
    When I run "npm ci" in the repo root
    Then the command exits with code 0
    And the output does not contain "ERESOLVE"
    And ".npmrc" does not set "legacy-peer-deps" or "force"
    When I run "npm ls @nestjs/graphql @nestjs/apollo @ptc-org/nestjs-query-graphql @ptc-org/nestjs-query-typeorm" in the repo root
    Then the command exits with code 0

  @api @critical @positive
  Scenario: [63.7] A GraphQL service serves a module in the shape the CLI generates
    Given a test fixture entity "Note" with a "title" column and a NoteDTO that uses "IDField" and "FilterableField"
    And a test fixture module that copies "module-graphql.eta" with "@ptc-org" imports
    And a test root module with "buildGraphQLModuleOptions()", the fixture module and pglite with entities ["Note"] and synchronize true
    When the app boots with "configureNestApp"
    And I POST "/graphql" with mutation 'createOneNote(input: { note: { title: "First" } }) { id title }'
    Then the response field "data.createOneNote.title" is "First"
    When I POST "/graphql" with query "{ notes { edges { node { title } } } }"
    Then the response field "data.notes.edges[0].node.title" is "First"

  @api @regression @edge-case
  Scenario Outline: [63.8] The GraphQL module writes a schema file only in local development
    Given AWS_LAMBDA_FUNCTION_NAME is "<lambda>" and NODE_ENV is "<nodeEnv>"
    When "buildGraphQLModuleOptions()" runs
    Then the option "autoSchemaFile" is <schemaFile>
    And the option "context" maps "{ req }" to "{ req }"

    Examples:
      | lambda | nodeEnv     | schemaFile                               |
      | svc    | development | true                                     |
      |        | production  | true                                     |
      |        | test        | true                                     |
      |        | development | join(process.cwd(), "src/schema.gql")    |

  @api @regression @negative
  Scenario: [63.9] A database error in a GraphQL resolver returns a GraphQL error
    Given the 63.7 test app with "configureNestApp" and a unique index on "Note.title"
    When I POST "/graphql" twice with mutation 'createOneNote(input: { note: { title: "Same" } }) { id }'
    Then the second response has a non-empty "errors" list
    And no error message contains "switchToHttp" or "Cannot read properties"
    And the app still answers query "{ health }" with "ok"

  @api @regression @negative
  Scenario: [63.10] Startup fails when .apsorc is not valid JSON
    Given the ".apsorc" file contains "{ not json"
    When "loadAppModule" runs
    Then it throws an error with message that starts with "Cannot read .apsorc:"
    And neither "./app.module.rest" nor "./app.module.graphql" is loaded

  @api @regression @negative
  Scenario: [63.11] A Lambda bootstrap retries after an apiType error
    Given the ".apsorc" file has "apiType" "soap"
    When the Lambda "bootstrap" function runs
    Then it rejects with the unsupported apiType error
    And NestFactory.create is not called
    When the ".apsorc" file changes to "apiType" "rest" and "bootstrap" runs again
    Then NestFactory.create receives the AppModule from "./app.module.rest"

  @api @regression @edge-case
  Scenario: [63.12] A GraphQL service starts with no database
    Given the ".apsorc" file has "apiType" "graphql"
    And DATABASE_TYPE is "none"
    When the app boots through "loadAppModule" and "configureNestApp"
    And I POST "/graphql" with query "{ health }"
    Then the response field "data.health" is "ok"
    And no TypeORM DataSource is initialized
