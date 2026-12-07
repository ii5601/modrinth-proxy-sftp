import SftpProfilesClient from './SftpProfilesClient'
import { accountSettingsMetadata, requireUser } from '../accountPage'

export const dynamic = 'force-dynamic'

export async function generateMetadata() {
  return accountSettingsMetadata('SFTP')
}

export default async function SftpSettingsPage() {
  await requireUser('/settings/sftp')
  return <SftpProfilesClient />
}
