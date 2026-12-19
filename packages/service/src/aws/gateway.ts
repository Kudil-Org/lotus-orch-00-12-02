// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import {
  AdminCreateUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStacksCommand,
  CloudFormationClient,
} from '@aws-sdk/client-cloudformation';
import { GetLifecyclePoliciesCommand, DLMClient } from '@aws-sdk/client-dlm';
import { DescribeInstancesCommand, DescribeVolumesCommand, EC2Client, RebootInstancesCommand } from '@aws-sdk/client-ec2';
import { ChangeResourceRecordSetsCommand, Route53Client } from '@aws-sdk/client-route-53';
import {
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  SendCommandCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import type { OfficeSize } from '@lotus-orch/shared';

export interface AssumedRoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

export interface AwsStackInfo {
  exists: boolean;
  status: string | null;
  statusReason: string | null;
  machineId: string | null;
  machineAddress: string | null;
}

export interface AwsFreshOfficeInspection {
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
  inviteCustomerInCognito(email: string, name: string, uiAddress: string): Promise<{ cognitoSub: string | null }>;
  verifyCustomerAccess(
    accountId: string,
    externalId: string,
    region: string,
  ): Promise<{ ok: true; actualAccountId: string; credentials: AssumedRoleCredentials } | { ok: false; reason: string }>;
  createOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
    templateUrl: string,
    size: OfficeSize,
  ): Promise<void>;
  describeOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
  ): Promise<AwsStackInfo>;
  deleteOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
  ): Promise<void>;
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
  ): Promise<string>;
  getSsmCommandResult(
    credentials: AssumedRoleCredentials,
    region: string,
    commandId: string,
    instanceId: string,
  ): Promise<AwsSsmExecutionResult>;
  rebootEc2Instance(
    credentials: AssumedRoleCredentials,
    region: string,
    instanceId: string,
  ): Promise<void>;
  inspectOfficeFresh(
    accountId: string,
    externalId: string,
    region: string,
    stackName: string,
    expectedInstanceId: string | null,
  ): Promise<AwsFreshOfficeInspection>;
}

export interface RealAwsConfig {
  providerRegion: string;
  cognitoUserPoolId: string;
  route53ZoneId: string;
}

export class RealAwsGateway implements AwsGateway {
  private readonly cognito: CognitoIdentityProviderClient;
  private readonly sts: STSClient;
  private readonly route53: Route53Client;

  constructor(private readonly config: RealAwsConfig) {
    this.cognito = new CognitoIdentityProviderClient({ region: config.providerRegion });
    this.sts = new STSClient({ region: config.providerRegion });
    this.route53 = new Route53Client({ region: config.providerRegion });
  }

  async inviteCustomerInCognito(
    email: string,
    name: string,
    uiAddress: string,
  ): Promise<{ cognitoSub: string | null }> {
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
    return { cognitoSub: subAttr?.Value ?? null };
  }

  async verifyCustomerAccess(
    accountId: string,
    externalId: string,
    region: string,
  ): Promise<
    | { ok: true; actualAccountId: string; credentials: AssumedRoleCredentials }
    | { ok: false; reason: string }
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
      const customerSts = new STSClient({ region, credentials });
      const ident = await customerSts.send(new GetCallerIdentityCommand({}));
      if (ident.Account !== accountId) {
        return { ok: false, reason: 'Assumed role account does not match the provided AWS account number.' };
      }
      return { ok: true, actualAccountId: ident.Account, credentials };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to assume the customer access role.';
      return { ok: false, reason: msg };
    }
  }

  async createOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
    templateUrl: string,
    size: OfficeSize,
  ): Promise<void> {
    const cfn = new CloudFormationClient({ region, credentials });
    await cfn.send(
      new CreateStackCommand({
        StackName: stackName,
        TemplateURL: templateUrl,
        Capabilities: ['CAPABILITY_NAMED_IAM'],
        Parameters: [
          { ParameterKey: 'Size', ParameterValue: size },
          { ParameterKey: 'DiskGb', ParameterValue: '100' },
        ],
        Tags: [{ Key: 'lotus-office', Value: 'true' }],
      }),
    );
  }

  async describeOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
  ): Promise<AwsStackInfo> {
    const cfn = new CloudFormationClient({ region, credentials });
    try {
      const res = await cfn.send(new DescribeStacksCommand({ StackName: stackName }));
      const stack = res.Stacks?.[0];
      if (!stack) {
        return { exists: false, status: null, statusReason: null, machineId: null, machineAddress: null };
      }
      const machineId = stack.Outputs?.find((o) => o.OutputKey === 'MachineId')?.OutputValue ?? null;
      const machineAddress = stack.Outputs?.find((o) => o.OutputKey === 'MachineAddress')?.OutputValue ?? null;
      return {
        exists: true,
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
    const cfn = new CloudFormationClient({ region, credentials });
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
    const ssm = new SSMClient({ region, credentials });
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
  ): Promise<string> {
    const ssm = new SSMClient({ region, credentials });
    const res = await ssm.send(
      new SendCommandCommand({
        DocumentName: 'AWS-RunShellScript',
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

  async getSsmCommandResult(
    credentials: AssumedRoleCredentials,
    region: string,
    commandId: string,
    instanceId: string,
  ): Promise<AwsSsmExecutionResult> {
    const ssm = new SSMClient({ region, credentials });
    const res = await ssm.send(
      new GetCommandInvocationCommand({
        CommandId: commandId,
        InstanceId: instanceId,
      }),
    );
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
    const ec2 = new EC2Client({ region, credentials });
    await ec2.send(new RebootInstancesCommand({ InstanceIds: [instanceId] }));
  }

  async inspectOfficeFresh(
    accountId: string,
    externalId: string,
    region: string,
    stackName: string,
    expectedInstanceId: string | null,
  ): Promise<AwsFreshOfficeInspection> {
    const access = await this.verifyCustomerAccess(accountId, externalId, region);
    if (!access.ok) {
      return {
        accessState: 'gone',
        machineState: expectedInstanceId ? 'removed' : 'none',
        diskGb: null,
        backupState: 'none',
        backupEveryHours: null,
        backupKept: null,
        failure: 'The Service can no longer assume the customer access role.',
      };
    }

    const stack = await this.describeOfficeStack(access.credentials, region, stackName);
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

    let diskGb: number | null = null;
    let instanceRunning = false;
    const instanceId = stack.machineId ?? expectedInstanceId;
    if (instanceId) {
      const ec2 = new EC2Client({ region, credentials: access.credentials });
      const instRes = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
      const inst = instRes.Reservations?.[0]?.Instances?.[0];
      instanceRunning = inst?.State?.Name === 'running';
      const volId = inst?.BlockDeviceMappings?.[0]?.Ebs?.VolumeId;
      if (volId) {
        const volRes = await ec2.send(new DescribeVolumesCommand({ VolumeIds: [volId] }));
        diskGb = volRes.Volumes?.[0]?.Size ?? null;
      }
    }

    let backupState: 'none' | 'on' | 'off' = 'none';
    let backupEveryHours: 24 | null = null;
    let backupKept: 7 | null = null;
    const dlm = new DLMClient({ region, credentials: access.credentials });
    const policies = await dlm.send(
      new GetLifecyclePoliciesCommand({
        TagsToAdd: ['lotus-office=true'],
      }),
    ).catch(() => dlm.send(new GetLifecyclePoliciesCommand({})));

    const matchingPolicy = policies.Policies?.find((p) =>
      p.Description?.includes('office') || p.Tags?.['lotus-office'] === 'true',
    );
    if (matchingPolicy) {
      backupState = matchingPolicy.State === 'ENABLED' ? 'on' : 'off';
      backupEveryHours = 24;
      backupKept = 7;
    }

    const machineState: AwsFreshOfficeInspection['machineState'] =
      stack.status === 'CREATE_COMPLETE' && instanceRunning
        ? 'ready'
        : stack.status?.includes('DELETE')
          ? 'removed'
          : 'making';

    return {
      accessState: 'given',
      machineState,
      diskGb,
      backupState,
      backupEveryHours,
      backupKept,
      failure: instanceRunning ? null : 'The cloud machine is not currently running.',
    };
  }
}
