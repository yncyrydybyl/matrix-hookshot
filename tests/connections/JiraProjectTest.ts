import { expect } from "chai";
import { AppserviceMock } from "../utils/AppserviceMock";
import { IntentMock } from "../utils/IntentMock";
import {
  JiraProjectConnection,
  JiraProjectConnectionState,
} from "../../src/Connections/JiraProject";
import { UserTokenStore } from "../../src/tokens/UserTokenStore";
import { ApiError } from "../../src/api";
import { JiraAccount, JiraIssue } from "../../src/jira/Types";
import {
  JiraIssueEvent,
  JiraIssueUpdatedEvent,
} from "../../src/jira/WebhookTypes";

const ROOM_ID = "!foo:bar";
const PROJECT_URL = "https://example.atlassian.net/projects/OPS";

const JIRA_USER = {
  self: "https://example.atlassian.net/rest/api/2/user?accountId=1",
  accountId: "1",
  avatarUrls: {},
  displayName: "Alice",
  active: true,
  timeZone: "UTC",
  accountType: "atlassian",
} as JiraAccount;

function createIssue(labels?: string[]): JiraIssue {
  return {
    self: "https://example.atlassian.net/rest/api/2/issue/10001",
    id: "10001",
    key: "OPS-1",
    fields: {
      summary: "Something broke",
      issuetype: {},
      project: {
        self: "https://example.atlassian.net/rest/api/2/project/10000",
        id: "10000",
        key: "OPS",
        name: "Ops",
        projectTypeKey: "software",
      },
      assignee: null,
      priority: {},
      status: {},
      creator: JIRA_USER,
      ...(labels && { labels }),
    },
  };
}

function createdEvent(labels?: string[]): JiraIssueEvent {
  return {
    webhookEvent: "issue_created",
    issue: createIssue(labels),
  } as unknown as JiraIssueEvent;
}

function updatedEvent(labels?: string[]): JiraIssueUpdatedEvent {
  return {
    webhookEvent: "issue_updated",
    issue: createIssue(labels),
    user: JIRA_USER,
    changelog: {
      id: "1",
      items: [
        {
          field: "summary",
          fieldtype: "jira",
          fieldId: "summary",
          from: null,
          fromString: "Old",
          to: null,
          toString: "Something broke",
        },
      ],
    },
  } as unknown as JiraIssueUpdatedEvent;
}

function createConnection(state: Partial<JiraProjectConnectionState> = {}): {
  connection: JiraProjectConnection;
  intent: IntentMock;
} {
  const as = AppserviceMock.create();
  const intent = as.getIntentForUserId("@jira:example.test");
  const connection = new JiraProjectConnection(
    ROOM_ID,
    as,
    intent,
    JiraProjectConnection.validateState({
      url: PROJECT_URL,
      events: ["issue_created", "issue_updated"],
      ...state,
    }),
    "state_key",
    {} as UserTokenStore,
  );
  return { connection, intent };
}

describe("JiraProjectConnection", () => {
  describe("validateState", () => {
    it("accepts label filters", () => {
      const state = JiraProjectConnection.validateState({
        url: PROJECT_URL,
        includingLabels: ["security"],
        excludingLabels: ["wontfix"],
      });
      expect(state.includingLabels).to.deep.equal(["security"]);
      expect(state.excludingLabels).to.deep.equal(["wontfix"]);
    });

    it("leaves label filters unset by default", () => {
      const state = JiraProjectConnection.validateState({ url: PROJECT_URL });
      expect(state.includingLabels).to.be.undefined;
      expect(state.excludingLabels).to.be.undefined;
    });

    it("treats null label filters as unset", () => {
      const state = JiraProjectConnection.validateState({
        url: PROJECT_URL,
        includingLabels: null,
        excludingLabels: null,
      });
      expect(state.includingLabels).to.be.undefined;
      expect(state.excludingLabels).to.be.undefined;
    });

    it("rejects a non-array label filter", () => {
      expect(() =>
        JiraProjectConnection.validateState({
          url: PROJECT_URL,
          includingLabels: "security",
        }),
      ).to.throw(ApiError, "Expected 'includingLabels' to be an array");
    });

    it("rejects non-string labels", () => {
      expect(() =>
        JiraProjectConnection.validateState({
          url: PROJECT_URL,
          excludingLabels: [1],
        }),
      ).to.throw(ApiError, "Expected 'excludingLabels' to be an array");
    });
  });

  describe("label filters", () => {
    it("notifies on all issues without label filters", async () => {
      const { connection, intent } = createConnection();
      await connection.onJiraIssueCreated(createdEvent());
      await connection.onJiraIssueCreated(createdEvent(["anything"]));
      expect(intent.sentEvents).to.have.lengthOf(2);
    });

    it("only notifies on issues with an included label", async () => {
      const { connection, intent } = createConnection({
        includingLabels: ["security", "customer-x"],
      });
      await connection.onJiraIssueCreated(createdEvent(["other"]));
      await connection.onJiraIssueCreated(createdEvent());
      intent.expectNoEvent();
      await connection.onJiraIssueCreated(createdEvent(["other", "security"]));
      intent.expectEventBodyContains("OPS-1", 0);
    });

    it("does not notify on issues with an excluded label", async () => {
      const { connection, intent } = createConnection({
        excludingLabels: ["wontfix"],
      });
      await connection.onJiraIssueCreated(createdEvent(["wontfix"]));
      intent.expectNoEvent();
      await connection.onJiraIssueCreated(createdEvent(["bug"]));
      expect(intent.sentEvents).to.have.lengthOf(1);
    });

    it("lets excludingLabels win over includingLabels", async () => {
      const { connection, intent } = createConnection({
        includingLabels: ["security"],
        excludingLabels: ["wontfix"],
      });
      await connection.onJiraIssueCreated(
        createdEvent(["security", "wontfix"]),
      );
      intent.expectNoEvent();
    });

    it("matches labels case-sensitively", async () => {
      const { connection, intent } = createConnection({
        includingLabels: ["security"],
      });
      await connection.onJiraIssueCreated(createdEvent(["Security"]));
      intent.expectNoEvent();
    });

    it("clears a filter when the provisioner sends an empty list", async () => {
      const { connection, intent } = createConnection({
        id: "10000",
        includingLabels: ["security"],
      });
      Object.assign(intent.underlyingClient, {
        sendStateEvent: async () => "$event",
      });
      await connection.provisionerUpdateConfig("@alice:example.test", {
        includingLabels: [],
      });
      await connection.onJiraIssueCreated(createdEvent(["other"]));
      expect(intent.sentEvents).to.have.lengthOf(1);
    });

    it("applies label filters to updated issues", async () => {
      const { connection, intent } = createConnection({
        includingLabels: ["security"],
      });
      await connection.onJiraIssueUpdated(updatedEvent(["other"]));
      intent.expectNoEvent();
      await connection.onJiraIssueUpdated(updatedEvent(["security"]));
      intent.expectEventBodyContains("Alice updated JIRA", 0);
    });
  });
});
