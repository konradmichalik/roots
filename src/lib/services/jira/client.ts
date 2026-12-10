import { ApiClient, type ApiClientConfig } from '../base-client';
import type {
  JiraSearchResponse,
  JiraIssue,
  JiraWorklog,
  JiraUser,
  JiraWorklogResponse,
  JiraCreateWorklogPayload,
  JiraUpdateWorklogPayload
} from './types';
import { logger } from '../../utils/logger';
import { validateResponse } from '../validate';
import {
  jiraUserSchema,
  jiraSearchResponseSchema,
  jiraWorklogResponseSchema,
  jiraWorklogSchema
} from './schemas';

export interface JiraWorklogClientConfig extends ApiClientConfig {
  instanceType: 'cloud' | 'server';
}

export interface WorklogWithIssue {
  worklog: JiraWorklog;
  issueKey: string;
  issueSummary: string;
  issueType?: string;
  projectKey?: string;
  epicKey?: string;
  components?: string[];
  labels?: string[];
}

export abstract class JiraWorklogClient extends ApiClient {
  protected currentUser: JiraUser | null = null;

  protected get serviceName(): string {
    return 'Jira';
  }

  protected abstract get apiVersion(): string;
  protected abstract isCurrentUser(author: JiraWorklog['author']): boolean;
  protected abstract storeCurrentUser(user: JiraUser): void;
  protected abstract formatWorklogPayload(
    payload: JiraCreateWorklogPayload | JiraUpdateWorklogPayload
  ): Record<string, unknown>;

  /** Search endpoint path — Cloud v3 uses /search/jql, Server v2 uses /search */
  protected get searchPath(): string {
    return `/rest/api/${this.apiVersion}/search`;
  }

  /** Whether the search endpoint uses token-based pagination (Cloud v3) vs offset-based (Server v2) */
  protected get usesTokenPagination(): boolean {
    return false;
  }

  async testConnection(): Promise<{ success: boolean; user?: JiraUser; error?: string }> {
    try {
      logger.connection('Testing Jira connection');
      const raw = await this.request<JiraUser>('GET', `/rest/api/${this.apiVersion}/myself`);
      const user = validateResponse(jiraUserSchema, raw, 'Jira myself');
      this.storeCurrentUser(user);
      logger.connectionSuccess(`Jira connected as ${user.displayName}`);
      return { success: true, user };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Connection failed';
      logger.error('Jira connection test failed', error);
      return { success: false, error: message };
    }
  }

  async getWorklogsForRange(from: string, to: string): Promise<WorklogWithIssue[]> {
    const issues = await this.searchIssuesWithWorklogs(from, to);

    const allWorklogs: WorklogWithIssue[] = [];

    for (const issue of issues) {
      const worklogs = await this.collectWorklogs(issue);
      const filtered = worklogs.filter((w) => {
        const worklogDate = w.started.split('T')[0];
        return worklogDate >= from && worklogDate <= to && this.isCurrentUser(w.author);
      });

      // Resolve epic key: prefer parent with issuetype 'Epic', fallback to customfield_10001
      const epicKey = this.resolveEpicKey(issue);
      const components = issue.fields.components?.map((c) => c.name);
      const labels = issue.fields.labels;

      for (const worklog of filtered) {
        allWorklogs.push({
          worklog,
          issueKey: issue.key,
          issueSummary: issue.fields.summary,
          issueType: issue.fields.issuetype?.name,
          projectKey: issue.fields.project?.key,
          epicKey,
          components: components?.length ? components : undefined,
          labels: labels?.length ? labels : undefined
        });
      }
    }

    logger.info(`Found ${allWorklogs.length} Jira worklogs for ${from} to ${to}`);
    return allWorklogs;
  }

  private async searchIssuesWithWorklogs(from: string, to: string): Promise<JiraIssue[]> {
    // Without the author clause Jira returns every issue anyone logged work on in the range.
    const jql = `worklogAuthor = currentUser() AND worklogDate >= "${from}" AND worklogDate <= "${to}"`;
    const allIssues: JiraIssue[] = [];
    let startAt = 0;
    const maxResults = 50;
    let nextPageToken: string | undefined;

    logger.info(`Searching Jira issues: ${jql}`);

    while (true) {
      const body: Record<string, unknown> = {
        jql,
        maxResults,
        fields: [
          'summary',
          'issuetype',
          'project',
          'worklog',
          'parent',
          'components',
          'labels',
          'customfield_10001'
        ]
      };

      // Cloud v3 /search/jql uses nextPageToken; Server v2 /search uses startAt
      if (this.usesTokenPagination) {
        if (nextPageToken) {
          body.nextPageToken = nextPageToken;
        }
      } else {
        body.startAt = startAt;
      }

      const raw = await this.request<JiraSearchResponse>('POST', this.searchPath, body);
      const response = validateResponse(jiraSearchResponseSchema, raw, 'Jira search');

      allIssues.push(...response.issues);

      if (this.usesTokenPagination) {
        if (response.issues.length === 0 || response.isLast === true) break;
        nextPageToken = response.nextPageToken;
        if (!nextPageToken) break;
      } else {
        const pageSize = response.maxResults ?? response.issues.length;
        if (allIssues.length >= (response.total ?? 0) || pageSize === 0) break;
        startAt = (response.startAt ?? startAt) + pageSize;
      }
    }

    logger.info(`Found ${allIssues.length} issues with worklogs`);
    return allIssues;
  }

  private async collectWorklogs(issue: JiraIssue): Promise<JiraWorklog[]> {
    const inlineWorklogs = issue.fields.worklog;

    if (inlineWorklogs && inlineWorklogs.total <= inlineWorklogs.maxResults) {
      return inlineWorklogs.worklogs;
    }

    return this.fetchAllWorklogs(issue.key);
  }

  private async fetchAllWorklogs(issueKey: string): Promise<JiraWorklog[]> {
    const allWorklogs: JiraWorklog[] = [];
    let startAt = 0;
    const maxResults = 1000;

    while (true) {
      const raw = await this.request<JiraWorklogResponse>(
        'GET',
        `/rest/api/${this.apiVersion}/issue/${issueKey}/worklog?startAt=${startAt}&maxResults=${maxResults}`
      );
      const response = validateResponse(
        jiraWorklogResponseSchema,
        raw,
        `Jira worklogs ${issueKey}`
      );

      allWorklogs.push(...response.worklogs);

      if (allWorklogs.length >= response.total) break;
      startAt += maxResults;
    }

    return allWorklogs;
  }

  private resolveEpicKey(issue: JiraIssue): string | undefined {
    // Cloud: parent with issuetype 'Epic'
    const parent = issue.fields.parent;
    if (parent?.fields?.issuetype?.name === 'Epic') {
      return parent.key;
    }
    // Server fallback: customfield_10001 (Epic Link)
    if (issue.fields.customfield_10001) {
      return issue.fields.customfield_10001;
    }
    return undefined;
  }

  extractWorklogComment(comment: JiraWorklog['comment']): string | undefined {
    if (!comment) return undefined;
    if (typeof comment === 'string') return comment;
    return this.extractAdfText(comment);
  }

  private extractAdfText(doc: {
    content?: Array<{ type: string; text?: string; content?: unknown[] }>;
  }): string {
    if (!doc.content) return '';
    const parts: string[] = [];
    for (const node of doc.content) {
      if (node.text) {
        parts.push(node.text);
      } else if (node.content) {
        parts.push(this.extractAdfText(node as typeof doc));
      }
    }
    return parts.join('');
  }

  /**
   * Create a new worklog on an issue
   */
  async createWorklog(issueKey: string, payload: JiraCreateWorklogPayload): Promise<JiraWorklog> {
    logger.info(`Creating worklog on ${issueKey}`, { seconds: payload.timeSpentSeconds });
    const formattedPayload = this.formatWorklogPayload(payload);
    const raw = await this.request<JiraWorklog>(
      'POST',
      `/rest/api/${this.apiVersion}/issue/${issueKey}/worklog`,
      formattedPayload
    );
    return validateResponse(jiraWorklogSchema, raw, 'Jira create worklog');
  }

  /**
   * Update an existing worklog
   */
  async updateWorklog(
    issueKey: string,
    worklogId: string,
    payload: JiraUpdateWorklogPayload
  ): Promise<JiraWorklog> {
    logger.info(`Updating worklog ${worklogId} on ${issueKey}`);
    const formattedPayload = this.formatWorklogPayload(payload);
    const raw = await this.request<JiraWorklog>(
      'PUT',
      `/rest/api/${this.apiVersion}/issue/${issueKey}/worklog/${worklogId}`,
      formattedPayload
    );
    return validateResponse(jiraWorklogSchema, raw, 'Jira update worklog');
  }

  /**
   * Delete a worklog
   */
  async deleteWorklog(issueKey: string, worklogId: string): Promise<void> {
    logger.info(`Deleting worklog ${worklogId} from ${issueKey}`);
    await this.request<void>(
      'DELETE',
      `/rest/api/${this.apiVersion}/issue/${issueKey}/worklog/${worklogId}`
    );
  }
}
