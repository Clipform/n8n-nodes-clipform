import type {
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
	IDataObject,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes } from 'n8n-workflow';

const BASE_URL = 'https://api.clipform.io';

/**
 * Pull an HTTP status code out of whatever shape `httpRequestWithAuthentication`
 * throws - it can surface as `httpCode`/`statusCode` on the error itself, or
 * nested under `response.status` (and, when wrapped, `cause.response.status`).
 */
function extractStatusCode(error: unknown): number | undefined {
	if (typeof error !== 'object' || error === null) {
		return undefined;
	}
	const err = error as IDataObject & {
		httpCode?: string | number;
		statusCode?: number;
		response?: { status?: number };
		cause?: { response?: { status?: number } };
	};
	const raw = err.httpCode ?? err.statusCode ?? err.response?.status ?? err.cause?.response?.status;
	return raw === undefined ? undefined : Number(raw);
}

/**
 * Trigger node: starts a workflow whenever a Clipform form is completed.
 *
 * On activation it registers n8n's webhook URL via POST /v1/connect/hooks and
 * stores the returned subscription id; on deactivation it deletes it. The
 * subscription is workspace-wide - every form's completion fires it - so the
 * payload's form_id / form_name / form_tags are used to filter downstream.
 */
export class ClipformTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Clipform Trigger',
		name: 'clipformTrigger',
		icon: { light: 'file:clipform.svg', dark: 'file:clipform.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: 'On form completed',
		description: 'Starts the workflow when a Clipform form is completed',
		defaults: {
			name: 'Clipform Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'clipformApi',
				required: true,
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName:
					'This trigger fires for every completed form in your workspace. Use the <code>form_id</code> / <code>form_name</code> / <code>form_tags</code> fields in the output to filter to a specific form.',
				name: 'notice',
				type: 'notice',
				default: '',
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				return Boolean(webhookData.hookId);
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const webhookUrl = this.getNodeWebhookUrl('default') as string;
				const response = (await this.helpers.httpRequestWithAuthentication.call(
					this,
					'clipformApi',
					{
						method: 'POST',
						baseURL: BASE_URL,
						url: '/v1/connect/hooks',
						body: { targetUrl: webhookUrl },
						json: true,
					},
				)) as IDataObject;

				if (!response?.id) {
					return false;
				}

				const webhookData = this.getWorkflowStaticData('node');
				webhookData.hookId = response.id;
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const webhookData = this.getWorkflowStaticData('node');
				if (!webhookData.hookId) {
					return true;
				}

				try {
					await this.helpers.httpRequestWithAuthentication.call(this, 'clipformApi', {
						method: 'DELETE',
						baseURL: BASE_URL,
						url: `/v1/connect/hooks/${webhookData.hookId}`,
					});
				} catch (error) {
					if (extractStatusCode(error) === 404) {
						// Already deleted upstream (e.g. the API key was revoked and the
						// subscription was cleaned up server-side) - nothing left to do.
						delete webhookData.hookId;
						return true;
					}

					throw new NodeApiError(this.getNode(), error as JsonObject, {
						message: 'Failed to remove the Clipform webhook subscription',
					});
				}

				delete webhookData.hookId;
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const body = this.getBodyData();
		return {
			workflowData: [this.helpers.returnJsonArray(body as IDataObject)],
		};
	}
}
