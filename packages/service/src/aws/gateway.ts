// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import {
  AdminCreateUserCommand,
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
  DescribeUserPoolCommand,
  type UserPoolType,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStacksCommand,
  CloudFormationClient,
} from '@aws-sdk/client-cloudformation';
import { GetLifecyclePolicyCommand, DLMClient } from '@aws-sdk/client-dlm';
import {
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
  RebootInstancesCommand,
} from '@aws-sdk/client-ec2';
import { ChangeResourceRecordSetsCommand, Route53Client } from '@aws-sdk/client-route-53';
import {
  CancelCommandCommand,
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  ListCommandInvocationsCommand,
  SendCommandCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { randomUUID } from 'node:crypto';
import { OrchProblemError, type OfficeSize } from '@lotus-orch/shared';

export interface AssumedRoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

export interface AwsStackInfo {
  owner?: string;
  stackId?: string;
  backupPolicy?: string;
  createdAt?: string;
  exists: boolean;
  status: string | null;
  statusReason: string | null;
  machineId: string | null;
  machineAddress: string | null;
}

export interface AwsFreshOfficeInspection {
  size?: OfficeSize;
  madeAt?: string;
  accessState: 'given' | 'gone';
  machineState: 'none' | 'making' | 'installing' | 'ready' | 'removed';
  diskGb: number | null;
  backupState: 'none' | 'on' | 'off';
  backupEveryHours: 24 | null;
  backupKept: 7 | null;
  failure: string | null;
}

export interface AwsSsmExecutionResult {
  commandId: string;
  status: 'Success' | 'Failed' | 'TimedOut' | 'Cancelled' | 'InProgress';
  stdout: string;
  stderr: string;
}

export interface AwsGateway {
  readonly supportsMachineFacts?: boolean;
  inviteCustomerInCognito(
    email: string,
    name: string,
    uiAddress: string,
  ): Promise<{ cognitoSub: string | null }>;
  reconcileInvitation?(email:string,name:string,startedAt:Date): Promise<{cognitoSub:string|null}|null>;
  verifyCustomerAccess(
    accountId: string,
    externalId: string,
    region: string,
  ): Promise<
    { ok: true; actualAccountId: string; credentials: AssumedRoleCredentials } | { ok: false; reason: string }
  >;
  createOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
    templateUrl: string,
    size: OfficeSize,
    owner?: string,
    generation?: string,
  ): Promise<void>;
  describeOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
  ): Promise<AwsStackInfo>;
  deleteOfficeStack(credentials: AssumedRoleCredentials, region: string, stackName: string): Promise<void>;
  upsertDesktopDnsRecord(desktopName: string, ipAddress: string): Promise<void>;
  deleteDesktopDnsRecord(desktopName: string, ipAddress: string): Promise<void>;
  isSsmInstanceOnline(
    credentials: AssumedRoleCredentials,
    region: string,
    instanceId: string,
  ): Promise<boolean>;
  sendSsmShellScript(
    credentials: AssumedRoleCredentials,
    region: string,
    instanceId: string,
    scriptText: string,
    timeoutSeconds: number,
    correlation?: string,
  ): Promise<string>;
  findSsmCommand?(credentials: AssumedRoleCredentials, region: string, instanceId: string, correlation: string, startedAt?:Date): Promise<string | null>;
  cancelSsmCommand?(credentials: AssumedRoleCredentials, region: string, commandId: string, instanceId: string): Promise<void>;
  getSsmCommandResult(
    credentials: AssumedRoleCredentials,
    region: string,
    commandId: string,
    instanceId: string,
  ): Promise<AwsSsmExecutionResult>;
  rebootEc2Instance(credentials: AssumedRoleCredentials, region: string, instanceId: string): Promise<void>;
  inspectOfficeFresh(
    accountId: string,
    externalId: string,
    region: string,
    stackName: string,
    expectedInstanceId: string | null,
    owner?: string,
  ): Promise<AwsFreshOfficeInspection>;
}

export interface RealAwsConfig {
  providerRegion: string;
  cognitoUserPoolId: string;
  route53ZoneId: string;
}

// Cognito's default invitation contains temporary credentials but need not
// include the Orch portal. Do not invite until delivery has been configured.
export function validateInvitationDelivery(pool: UserPoolType | undefined, portal: string): void {
  const url = new URL(portal);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid configured invitation portal.');
  const message = pool?.AdminCreateUserConfig?.InviteMessageTemplate?.EmailMessage ?? '';
  const links = message.match(/https:\/\/[^\s<>"']+/g) ?? [];
  const exactLink = links.some((link) => {
    try {
      return new URL(link).href === url.href;
    } catch {
      return false;
    }
  });
  if (pool?.LambdaConfig?.CustomMessage && pool?.EmailConfiguration?.EmailSendingAccount === 'DEVELOPER')
    return;
  if (!message.includes('{username}') || !message.includes('{####}') || !exactLink) {
    throw new OrchProblemError(
      'part-not-answering',
      503,
      'Configure the Cognito invitation email with the Orch portal link before inviting customers.',
    );
  }
}

export class RealAwsGateway implements AwsGateway {
  readonly supportsMachineFacts = true;
  private readonly cognito: CognitoIdentityProviderClient;
  private readonly sts: STSClient;
  private readonly route53: Route53Client;

  constructor(private readonly config: RealAwsConfig) {
    this.cognito = new CognitoIdentityProviderClient({ region: config.providerRegion, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    this.sts = new STSClient({ region: config.providerRegion, maxAttempts: 2, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    this.route53 = new Route53Client({ region: config.providerRegion, maxAttempts: 2, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
  }

  async inviteCustomerInCognito(
    email: string,
    name: string,
    uiAddress: string,
  ): Promise<{ cognitoSub: string | null }> {
    const pool = await this.cognito.send(
      new DescribeUserPoolCommand({
        UserPoolId: this.config.cognitoUserPoolId,
      }),
    );
    validateInvitationDelivery(pool.UserPool, uiAddress);
    const res = await this.cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: this.config.cognitoUserPoolId,
        Username: email,
        DesiredDeliveryMediums: ['EMAIL'],
        ClientMetadata: {
          portalUrl: uiAddress,
        },
        UserAttributes: [
          { Name: 'email', Value: email },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'name', Value: name },
        ],
      }),
    );
    const subAttr = res.User?.Attributes?.find((a) => a.Name === 'sub');
    if (subAttr?.Value) return { cognitoSub: subAttr.Value };
    const user = await this.cognito.send(
      new AdminGetUserCommand({
        UserPoolId: this.config.cognitoUserPoolId,
        Username: res.User?.Username ?? email,
      }),
    ).catch(() => { throw new Error('Invitation issued but immutable identity was not confirmed.'); });
    const sub = user.UserAttributes?.find((a) => a.Name === 'sub')?.Value;
    if (!sub) throw new Error('Cognito did not supply an immutable identity.');
    return { cognitoSub: sub };
  }

  async reconcileInvitation(email:string,name:string,startedAt:Date):Promise<{cognitoSub:string|null}|null> {
    if (!Number.isFinite(startedAt.getTime()) || startedAt.getTime() <= 0) return null;
    const user = await this.cognito.send(new AdminGetUserCommand({UserPoolId:this.config.cognitoUserPoolId,Username:email}));
    const attrs = Object.fromEntries((user.UserAttributes ?? []).map(a=>[a.Name,a.Value]));
    if (!user.Enabled || !user.UserCreateDate || user.UserCreateDate.getTime() < startedAt.getTime()-1000 ||
        attrs.email?.toLowerCase()!==email.toLowerCase() || attrs.name!==name || attrs.email_verified!=='true' || !attrs.sub) return null;
    const groups=await this.cognito.send(new AdminListGroupsForUserCommand({UserPoolId:this.config.cognitoUserPoolId,Username:user.Username??email}));
    // Never adopt an existing privileged account or an incompletely enumerated group set.
    if (groups.NextToken || groups.Groups?.length) return null;
    return {cognitoSub:attrs.sub};
  }

  async verifyCustomerAccess(
    accountId: string,
    externalId: string,
    region: string,
    signal?: AbortSignal,
  ): Promise<
    { ok: true; actualAccountId: string; credentials: AssumedRoleCredentials } | { ok: false; reason: string }
  > {
    try {
      const roleArn = `arn:aws:iam::${accountId}:role/lotus-office-access`;
      const assumed = await this.sts.send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: 'lotus-orch-session',
          ExternalId: externalId,
          DurationSeconds: 3600,
        }),
        signal ? {abortSignal:signal} : {},
      );
      const creds = assumed.Credentials;
      if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
        return { ok: false, reason: 'AWS returned incomplete role credentials.' };
      }
      const credentials: AssumedRoleCredentials = {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.SessionToken,
      };
      const customerSts = new STSClient({ region, credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
      const ident = await customerSts.send(new GetCallerIdentityCommand({}), signal ? {abortSignal:signal} : {});
      if (ident.Account !== accountId) {
        return {
          ok: false,
          reason: 'Assumed role account does not match the provided AWS account number.',
        };
      }
      return { ok: true, actualAccountId: ident.Account, credentials };
    } catch (err) {
      if (
        err instanceof Error &&
        ['AccessDenied', 'AccessDeniedException', 'NoSuchEntity'].includes(err.name)
      )
        return { ok: false, reason: 'The office access role did not allow the connection.' };
      throw new OrchProblemError('part-not-answering', 503, 'AWS could not confirm the access status.');
    }
  }

  async createOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
    templateUrl: string,
    size: OfficeSize,
    owner?: string,
    generation = randomUUID(),
  ): Promise<void> {
    const cfn = new CloudFormationClient({ region, credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    await cfn.send(
      new CreateStackCommand({
        StackName: stackName,
        TemplateURL: templateUrl,
        Capabilities: ['CAPABILITY_NAMED_IAM'],
        Parameters: [
          { ParameterKey: 'Size', ParameterValue: size },
          { ParameterKey: 'DiskGb', ParameterValue: '100' },
        ],
        Tags: [
          { Key: 'lotus-office', Value: 'true' },
          ...(owner ? [{ Key: 'orch-customer', Value: owner }] : []),
        ],
        ...(owner ? { ClientRequestToken: 'office-' + generation } : {}),
      }),
    );
  }

  async describeOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
    signal?: AbortSignal,
  ): Promise<AwsStackInfo> {
    const cfn = new CloudFormationClient({ region, credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    try {
      const res = await cfn.send(new DescribeStacksCommand({ StackName: stackName }), signal ? {abortSignal:signal} : {});
      const stack = res.Stacks?.[0];
      if (!stack || stack.StackStatus === 'DELETE_COMPLETE') {
        return { exists: false, status: null, statusReason: null, machineId: null, machineAddress: null };
      }
      const machineId = stack.Outputs?.find((o) => o.OutputKey === 'MachineId')?.OutputValue ?? null;
      const machineAddress =
        stack.Outputs?.find((o) => o.OutputKey === 'MachineAddress')?.OutputValue ?? null;
      return {
        exists: true,
        ...(stack.StackId ? { stackId: stack.StackId } : {}),
        owner: stack.Tags?.find((t) => t.Key === 'orch-customer')?.Value ?? '',
        backupPolicy: stack.Outputs?.find((o) => o.OutputKey === 'BackupPolicy')?.OutputValue ?? '',
        createdAt: stack.CreationTime?.toISOString() ?? '',
        status: stack.StackStatus ?? null,
        statusReason: stack.StackStatusReason ?? null,
        machineId,
        machineAddress,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('does not exist')) {
        return { exists: false, status: null, statusReason: null, machineId: null, machineAddress: null };
      }
      throw err;
    }
  }

  async deleteOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
  ): Promise<void> {
    const cfn = new CloudFormationClient({ region, credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    await cfn.send(new DeleteStackCommand({ StackName: stackName }));
  }

  async upsertDesktopDnsRecord(desktopName: string, ipAddress: string): Promise<void> {
    await this.route53.send(
      new ChangeResourceRecordSetsCommand({
        HostedZoneId: this.config.route53ZoneId,
        ChangeBatch: {
          Changes: [
            {
              Action: 'UPSERT',
              ResourceRecordSet: {
                Name: desktopName,
                Type: 'A',
                TTL: 60,
                ResourceRecords: [{ Value: ipAddress }],
              },
            },
          ],
        },
      }),
    );
  }

  async deleteDesktopDnsRecord(desktopName: string, ipAddress: string): Promise<void> {
    try {
      await this.route53.send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: this.config.route53ZoneId,
          ChangeBatch: {
            Changes: [
              {
                Action: 'DELETE',
                ResourceRecordSet: {
                  Name: desktopName,
                  Type: 'A',
                  TTL: 60,
                  ResourceRecords: [{ Value: ipAddress }],
                },
              },
            ],
          },
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('not found') && !msg.includes('does not match')) {
        throw err;
      }
    }
  }

  async isSsmInstanceOnline(
    credentials: AssumedRoleCredentials,
    region: string,
    instanceId: string,
  ): Promise<boolean> {
    const ssm = new SSMClient({ region, credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    const res = await ssm.send(
      new DescribeInstanceInformationCommand({
        Filters: [{ Key: 'InstanceIds', Values: [instanceId] }],
      }),
    );
    const info = res.InstanceInformationList?.[0];
    return info?.PingStatus === 'Online';
  }

  async sendSsmShellScript(
    credentials: AssumedRoleCredentials,
    region: string,
    instanceId: string,
    scriptText: string,
    timeoutSeconds: number,
    correlation?: string,
  ): Promise<string> {
    const ssm = new SSMClient({ region, credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    const res = await ssm.send(
      new SendCommandCommand({
        DocumentName: 'AWS-RunShellScript',
        ...(correlation ? {Comment: correlation} : {}),
        InstanceIds: [instanceId],
        TimeoutSeconds: timeoutSeconds,
        Parameters: {
          commands: [scriptText],
          executionTimeout: [String(timeoutSeconds)],
        },
      }),
    );
    const commandId = res.Command?.CommandId;
    if (!commandId) {
      throw new Error('AWS Systems Manager did not return a command ID.');
    }
    return commandId;
  }

  async findSsmCommand(credentials: AssumedRoleCredentials, region: string, instanceId: string, correlation: string, startedAt?:Date) {
    const ssm = new SSMClient({region,credentials,maxAttempts:1,requestHandler:{connectionTimeout:2500,requestTimeout:6000,throwOnRequestTimeout:true}});
    let next: string | undefined;
    const signal=AbortSignal.timeout(10000);
    for (let page=0; page<20 && !signal.aborted; page++) {
      const found = await ssm.send(new ListCommandInvocationsCommand({InstanceId:instanceId, MaxResults:50, ...(next ? {NextToken: next} : {}), ...(startedAt && startedAt.getTime()>0 ? {Filters:[{key:'InvokedAfter',value:new Date(startedAt.getTime()-1000).toISOString()}]} : {})}), {abortSignal:signal});
      const matches = (found.CommandInvocations ?? []).filter(x => x.Comment===correlation && x.CommandId);
      if (matches.length === 1) return matches[0]!.CommandId!;
      if (matches.length > 1) return null;
      next = found.NextToken;
      if (!next) break;
    }
    return null;
  }

  async cancelSsmCommand(credentials: AssumedRoleCredentials, region: string, commandId: string, instanceId: string) {
    const ssm = new SSMClient({region, credentials,maxAttempts:1,requestHandler:{connectionTimeout:2500,requestTimeout:6000,throwOnRequestTimeout:true}});
    await ssm.send(new CancelCommandCommand({CommandId:commandId, InstanceIds:[instanceId]}));
  }

  async getSsmCommandResult(
    credentials: AssumedRoleCredentials,
    region: string,
    commandId: string,
    instanceId: string,
  ): Promise<AwsSsmExecutionResult> {
    const ssm = new SSMClient({ region, credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    const res = await ssm
      .send(
        new GetCommandInvocationCommand({
          CommandId: commandId,
          InstanceId: instanceId,
        }),
      )
      .catch((err) => {
        if (err?.name === 'InvocationDoesNotExist')
          return { Status: 'Pending', StandardOutputContent: '', StandardErrorContent: '' };
        throw err;
      });
    const rawStatus = res.Status ?? 'InProgress';
    const mapped: AwsSsmExecutionResult['status'] =
      rawStatus === 'Success' ||
      rawStatus === 'Failed' ||
      rawStatus === 'TimedOut' ||
      rawStatus === 'Cancelled'
        ? rawStatus
        : 'InProgress';
    return {
      commandId,
      status: mapped,
      stdout: res.StandardOutputContent ?? '',
      stderr: res.StandardErrorContent ?? '',
    };
  }

  async rebootEc2Instance(
    credentials: AssumedRoleCredentials,
    region: string,
    instanceId: string,
  ): Promise<void> {
    const ec2 = new EC2Client({ region, credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    await ec2.send(new RebootInstancesCommand({ InstanceIds: [instanceId] }));
  }

  async inspectOfficeFresh(
    accountId: string,
    externalId: string,
    region: string,
    stackName: string,
    expectedInstanceId: string | null,
    owner?: string,
  ): Promise<AwsFreshOfficeInspection> {
    // One shared deadline, including STS and all dependent reads.
    const signal = AbortSignal.timeout(15000);
    const access = await this.verifyCustomerAccess(accountId, externalId, region, signal);
    if (!access.ok) {
      return {
        accessState: 'gone',
        machineState: 'none',
        diskGb: null,
        backupState: 'none',
        backupEveryHours: null,
        backupKept: null,
        failure: 'The Service can no longer assume the customer access role.',
      };
    }

    const stack = await this.describeOfficeStack(access.credentials, region, stackName, signal);
    if (!stack.exists) {
      return {
        accessState: 'given',
        machineState: expectedInstanceId ? 'removed' : 'none',
        diskGb: null,
        backupState: 'none',
        backupEveryHours: null,
        backupKept: null,
        failure: expectedInstanceId ? 'The lotus-office stack is no longer present in AWS.' : null,
      };
    }

    if (
      (owner && stack.owner !== owner) ||
      (stack.machineId && expectedInstanceId && stack.machineId !== expectedInstanceId)
    ) {
      throw new OrchProblemError('part-not-answering', 503, 'The stack does not match the recorded office.');
    }
    if (stack.status === 'CREATE_IN_PROGRESS' || stack.status === 'UPDATE_IN_PROGRESS' || stack.status === 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS') {
      return { accessState:'given', machineState:'making', diskGb:null, backupState:'none', backupEveryHours:null, backupKept:null, failure:null };
    }
    let diskGb: number | null = null;
    let size: OfficeSize | undefined;
    let madeAt: string | undefined;
    let instanceRunning = false;
    const instanceId = stack.machineId ?? expectedInstanceId;
    const machineRead = async () => {
    if (instanceId) {
      const ec2 = new EC2Client({ region, credentials: access.credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
      const instRes = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }), signal ? {abortSignal:signal} : {}).catch(err => {
        if (err?.name === 'InvalidInstanceID.NotFound') return {Reservations:[]};
        throw err;
      });
      const inst = instRes.Reservations?.[0]?.Instances?.[0];
      size = (
        { 'm7i-flex.large': 'low', 'm7i-flex.xlarge': 'medium', 'm7i-flex.2xlarge': 'high' } as Record<
          string,
          OfficeSize
        >
      )[inst?.InstanceType ?? ''];
      madeAt = inst?.LaunchTime?.toISOString();
      instanceRunning = inst?.State?.Name === 'running';
      const volId = inst?.BlockDeviceMappings?.[0]?.Ebs?.VolumeId;
      if (volId) {
        const volRes = await ec2.send(new DescribeVolumesCommand({ VolumeIds: [volId] }), signal ? {abortSignal:signal} : {});
        diskGb = volRes.Volumes?.[0]?.Size ?? null;
      }
    }

    };
    let backupState: 'none' | 'on' | 'off' = 'none';
    let backupEveryHours: 24 | null = null;
    let backupKept: 7 | null = null;
    const dlm = new DLMClient({ region, credentials: access.credentials, maxAttempts: 1, requestHandler: { connectionTimeout: 2500, requestTimeout: 6000, throwOnRequestTimeout: true } });
    const backupRead = async () => {
    if (stack.backupPolicy) {
      const { Policy: p } = await dlm.send(new GetLifecyclePolicyCommand({ PolicyId: stack.backupPolicy }), signal ? {abortSignal:signal} : {}).catch(err => {
        if (err?.name === 'ResourceNotFoundException') return {Policy:undefined};
        throw err;
      });
      const schedule = p?.PolicyDetails?.Schedules?.find((s) => s.Name === 'nightly');
      const target = p?.PolicyDetails?.TargetTags?.some(
        (t) => t.Key === 'lotus-office' && t.Value === 'true',
      );
      if (schedule?.CreateRule?.Interval === 24 && schedule.CreateRule.IntervalUnit === 'HOURS')
        backupEveryHours = 24;
      if (schedule?.RetainRule?.Count === 7) backupKept = 7;
      backupState = p?.State === 'ENABLED' && target && backupKept && backupEveryHours ? 'on' : 'off';
    }
    };
    await Promise.all([machineRead(),backupRead()]);
    const machineState: AwsFreshOfficeInspection['machineState'] =
      stack.status === 'CREATE_COMPLETE' && instanceRunning
        ? 'ready'
        : stack.status === 'DELETE_COMPLETE'
          ? 'removed'
          : 'making';

    return {
      accessState: 'given',
      machineState,
      diskGb,
      backupState,
      backupEveryHours,
      backupKept,
      ...(size ? { size } : {}),
      ...(madeAt ? { madeAt } : {}),
      failure: !instanceRunning
        ? 'The cloud machine is not currently running.'
        : (backupState as AwsFreshOfficeInspection['backupState']) !== 'on'
          ? 'The expected nightly backup policy is missing, disabled or has changed.'
          : diskGb !== 100 || !size
            ? 'Machine configuration differs from the office specification.'
            : null,
    };
  }
}
