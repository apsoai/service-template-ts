@issue-64
Feature: Enable CORS from ALLOWED_ORIGINS in configureNestApp
  As a developer of a browser app on another origin
  I want a generated service to send CORS headers only to the origins in ALLOWED_ORIGINS
  So that browsers let only listed origins read the responses of the service

  @api @smoke @positive
  Scenario: [64.1] Answer a preflight from a listed origin with that origin in Access-Control-Allow-Origin
    Given ALLOWED_ORIGINS is "http://localhost:3000,https://app.example.com"
    And a Nest app is configured with configureNestApp
    When I send OPTIONS "/health" with header "Origin" "https://app.example.com", header "Access-Control-Request-Method" "POST" and header "Access-Control-Request-Headers" "authorization,content-type"
    Then the response status is 204
    And the response header "Access-Control-Allow-Origin" is "https://app.example.com"
    And the response header "Access-Control-Allow-Credentials" is "true"
    And the response header "Access-Control-Allow-Methods" contains "POST"
    And the response header "Access-Control-Allow-Headers" contains "authorization" and "content-type"

  @api @critical @positive
  Scenario: [64.2] Return Access-Control-Allow-Origin on a GET from a listed origin
    Given ALLOWED_ORIGINS is "http://localhost:3000,https://app.example.com"
    And a Nest app is configured with configureNestApp
    When I send GET "/health" with header "Origin" "http://localhost:3000"
    Then the response status is 200
    And the response header "Access-Control-Allow-Origin" is "http://localhost:3000"
    And the response header "Access-Control-Allow-Credentials" is "true"
    And the response header "Vary" contains "Origin"

  @api @critical @negative @security
  Scenario: [64.3] Send no Access-Control-Allow-Origin header to an origin that is not listed
    Given ALLOWED_ORIGINS is "http://localhost:3000,https://app.example.com"
    And a Nest app is configured with configureNestApp
    When I send GET "/health" with header "Origin" "https://evil.example.com"
    And I send OPTIONS "/health" with header "Origin" "https://evil.example.com" and header "Access-Control-Request-Method" "GET"
    Then the GET response status is 200
    And neither response has an "Access-Control-Allow-Origin" header
    And no response header has the value "*"

  @api @critical @security
  Scenario: [64.4] Send no CORS headers when ALLOWED_ORIGINS is unset
    Given ALLOWED_ORIGINS is unset
    And a Nest app is configured with configureNestApp
    When I send OPTIONS "/health" with header "Origin" "http://localhost:3000" and header "Access-Control-Request-Method" "GET"
    And I send GET "/health" with header "Origin" "http://localhost:3000"
    Then app.enableCors is not called
    And neither response has an "Access-Control-Allow-Origin" header
    And neither response has an "Access-Control-Allow-Credentials" header

  @api @regression @edge-case
  Scenario: [64.5] Trim spaces and ignore empty entries in ALLOWED_ORIGINS
    Given ALLOWED_ORIGINS is " http://localhost:3000 , ,https://app.example.com "
    And a Nest app is configured with configureNestApp
    When I send GET "/health" with header "Origin" "https://app.example.com"
    Then the response header "Access-Control-Allow-Origin" is "https://app.example.com"
    And parseAllowedOrigins returns exactly ["http://localhost:3000", "https://app.example.com"] for the same value

  @api @critical @edge-case @security
  Scenario Outline: [64.6] Send no CORS headers when ALLOWED_ORIGINS has no entries
    Given ALLOWED_ORIGINS is "<value>"
    And a Nest app is configured with configureNestApp
    When I send OPTIONS "/health" with header "Origin" "http://localhost:3000" and header "Access-Control-Request-Method" "GET"
    And I send GET "/health" with header "Origin" "http://localhost:3000"
    Then app.enableCors is not called
    And neither response has an "Access-Control-Allow-Origin" header
    And neither response has an "Access-Control-Allow-Credentials" header
    And parseAllowedOrigins returns an empty list for "<value>"

    Examples:
      | value |
      |       |
      |        |
      | ,   , |

  @api @regression @positive
  Scenario: [64.7] Use full origins with a scheme in the ALLOWED_ORIGINS examples and default
    When I read defaultConfig.ALLOWED_ORIGINS from "src/config/env.config.ts"
    And I parse ".env.example" with dotenv.parse
    Then defaultConfig.ALLOWED_ORIGINS is "http://localhost:3000"
    And each entry that parseAllowedOrigins returns for the ALLOWED_ORIGINS value in ".env.example" starts with "http://" or "https://"

  @api @critical @security
  Scenario: [64.8] Never allow a wildcard origin
    Given ALLOWED_ORIGINS is "http://localhost:3000,*"
    And a Nest app is configured with configureNestApp
    When I send GET "/health" with header "Origin" "*"
    And I send GET "/health" with header "Origin" "https://evil.example.com"
    Then parseAllowedOrigins returns exactly ["http://localhost:3000"] for "http://localhost:3000,*"
    And parseAllowedOrigins returns an empty list for "*"
    And neither response has an "Access-Control-Allow-Origin" header
