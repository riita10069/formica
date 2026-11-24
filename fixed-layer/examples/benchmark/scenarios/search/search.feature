Feature: Product search
  Scenario: Search finds every product whose name contains the query
    Then searching for "shoe" shows "running shoe"
    And searching for "shoe" shows "trail shoe"
