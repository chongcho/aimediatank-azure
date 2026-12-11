import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { BlobServiceClient, generateBlobSASQueryParameters, BlobSASPermissions, StorageSharedKeyCredential } from '@azure/storage-blob'
import { v4 as uuidv4 } from 'uuid'
import { buildUploadFileSizeExceededMessage } from '@/lib/uploadPlanConfig'
import { getMaxUploadFileBytes } from '@/lib/uploadMaxFileSize'
import { prisma } from '@/lib/prisma'
import { socialMediaForbiddenResponse } from '@/lib/socialAgeGate'

export const dynamic = 'force-dynamic'

// Generate SAS token for direct client-side upload to Azure Blob Storage
export async function POST(request: Request) {
  try {
    const session = await getServerSession(authOptions)

    if (!session?.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const ageBlock = await socialMediaForbiddenResponse(session.user.id)
    if (ageBlock) return ageBlock

    if (session.user.role !== 'SUBSCRIBER' && session.user.role !== 'ADMIN') {
      return NextResponse.json(
        { error: 'Only subscribers can upload media' },
        { status: 403 }
      )
    }

    const row = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { accountDeactivatedAt: true },
    })
    if (row?.accountDeactivatedAt) {
      return NextResponse.json({ error: 'Account is deactivated.' }, { status: 403 })
    }

    const { fileName, contentType, fileType, fileSize } = await request.json()

    if (!fileName || !contentType || !fileType) {
      return NextResponse.json(
        { error: 'fileName, contentType, and fileType are required' },
        { status: 400 }
      )
    }

    if (typeof fileSize !== 'number' || !Number.isFinite(fileSize) || fileSize < 0) {
      return NextResponse.json(
        { error: 'fileSize is required and must be a non-negative number' },
        { status: 400 }
      )
    }

    const maxBytes = await getMaxUploadFileBytes()
    if (fileSize > maxBytes) {
      return NextResponse.json(
        { error: buildUploadFileSizeExceededMessage(maxBytes, fileSize) },
        { status: 400 }
      )
    }

    // Validate file type
    const allowedTypes: Record<string, string[]> = {
      VIDEO: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v'],
      IMAGE: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
      MUSIC: ['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp3', 'audio/mp4', 'audio/aac'],
    }

    if (!['VIDEO', 'IMAGE', 'MUSIC'].includes(fileType)) {
      return NextResponse.json({ error: 'Invalid file type' }, { status: 400 })
    }

    // Extract base content type (without codec parameters like ";codecs=vp9,opus")
    const baseContentType = contentType.split(';')[0].trim()
    
    if (!allowedTypes[fileType].includes(baseContentType)) {
      return NextResponse.json(
        { error: `Invalid content type for ${fileType}: ${baseContentType}` },
        { status: 400 }
      )
    }

    // Get Azure credentials
    const connectionString = process.env.AZURE_STORAGE_CONNECTION_STRING
    if (!connectionString) {
      return NextResponse.json(
        { error: 'Azure storage not configured' },
        { status: 500 }
      )
    }

    // Parse connection string to get account name and key
    const connectionParts = connectionString.split(';').reduce((acc, part) => {
      const [key, ...values] = part.split('=')
      acc[key] = values.join('=')
      return acc
    }, {} as Record<string, string>)

    const accountName = connectionParts['AccountName']
    const accountKey = connectionParts['AccountKey']
    const containerName = process.env.AZURE_STORAGE_CONTAINER_NAME || 'media'

    if (!accountName || !accountKey) {
      return NextResponse.json(
        { error: 'Invalid Azure storage configuration' },
        { status: 500 }
      )
    }

    // Derive safe blob extension strictly from the validated MIME type (prevents path traversal / .html / .svg uploads)
    const extByContentType: Record<string, string> = {
      'video/mp4': 'mp4',
      'video/webm': 'webm',
      'video/quicktime': 'mov',
      'video/x-m4v': 'm4v',
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'audio/mpeg': 'mp3',
      'audio/mp3': 'mp3',
      'audio/wav': 'wav',
      'audio/ogg': 'ogg',
      'audio/mp4': 'm4a',
      'audio/aac': 'aac',
    }
    const safeExt = extByContentType[baseContentType] || 'bin'
    const blobName = `${uuidv4()}.${safeExt}`

    // Create least-privilege write-only SAS token (create + write only; no read or delete)
    const sharedKeyCredential = new StorageSharedKeyCredential(accountName, accountKey)
    const startsOn = new Date()
    const expiresOn = new Date(startsOn.getTime() + 15 * 60 * 1000) // 15 minutes

    const sasToken = generateBlobSASQueryParameters({
      containerName,
      blobName,
      permissions: BlobSASPermissions.parse('cw'),
      startsOn,
      expiresOn,
    }, sharedKeyCredential).toString()

    const blobUrl = `https://${accountName}.blob.core.windows.net/${containerName}/${blobName}`
    const uploadUrl = `${blobUrl}?${sasToken}`

    return NextResponse.json({
      uploadUrl,
      blobUrl,
      blobName,
    })
  } catch (error) {
    console.error('Error generating SAS token:', error)
    return NextResponse.json(
      { error: 'Failed to generate upload URL' },
      { status: 500 }
    )
  }
}

