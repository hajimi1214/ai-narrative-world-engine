import OfflineNotesPage from "../../../../components/chapters/offline-note-editor";

export default function OfflineNotesRoute({ params }: { params: { id: string } }) {
  return <OfflineNotesPage params={params} />;
}
