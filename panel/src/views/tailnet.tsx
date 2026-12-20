import { Layout } from "./layout";
import type * as VM from "./tailnet-vm";
type Chrome = { login: string; csrf: string };
const stub = (name: string) => ({ chrome, vm }: { chrome?: Chrome; vm: unknown }) => (
  <Layout title={name} login={chrome?.login} csrf={chrome?.csrf} current="tailnet" refresh={true}>
    <pre>{JSON.stringify(vm, null, 1)}</pre>
  </Layout>
);
export const DevicesPage = stub("devices");
export const DevicesFrame = ({ vm }: { vm: VM.DevicesVM }) => <pre>{JSON.stringify(vm)}</pre>;
export const AccessPage = stub("access");
export const AccessFrame = ({ vm }: { vm: VM.AccessVM }) => <pre>{JSON.stringify(vm)}</pre>;
export const SettingsPage = stub("settings");
export const ReviewPage = stub("review");
export const ChangesPage = stub("changes");
export const ChangesFrame = ({ vm }: { vm: VM.ChangesVM }) => <pre>{JSON.stringify(vm)}</pre>;
export const WorkflowPage = stub("workflow");
export const WorkflowFrame = ({ vm }: { vm: VM.WorkflowVM }) => <pre>{JSON.stringify(vm)}</pre>;
