import { ResourceWorkspace } from "../../../../components/resources/resource-workspace";
export default function ResourcePage({ params }: { params: { id: string; resource: string } }) { return <ResourceWorkspace key={`${params.id}:${params.resource}`} projectId={params.id} resource={params.resource} />; }
