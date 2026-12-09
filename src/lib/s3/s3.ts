import { Buffer } from 'node:buffer';
import process from 'node:process';

import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { BadRequestException, HttpException, InternalServerErrorException, Logger } from '@nestjs/common';
import { lookup } from 'mime-types';

import { formatFolderPath, getS3EnvPrefix, type S3FolderPath } from './s3-folder-paths';
import { s3KeyToPublicPath, s3UrlToKey, withAttachmentUrlVersion } from './s3-url.util';

import { convertImageType } from '../util/Image';
import { IMAGE_EXTENSIONS, S3CommonUploadRegex } from '../util/Regex';

import type { attachmentCreateSchema, attachmentSchema, attachmentUpdateSchema } from '../dtos/attachment.dto';
import type { z } from 'zod';

export type Attachment = z.infer<typeof attachmentSchema>;
export type AttachmentUpload = z.infer<typeof attachmentCreateSchema>;
export type AttachmentInput = z.infer<typeof attachmentUpdateSchema>;

const MAX_ATTACHMENT_BASENAME_LENGTH = 30;
const bucketName = process.env.S3_NAME;

const s3 = new S3Client({
	region: process.env.AWS_REGION,
	credentials: {
		accessKeyId: process.env.ACCESS_KEY_ID,
		secretAccessKey: process.env.SECRET_ACCESS_KEY,
	},
	// No default timeout: an unreachable endpoint would hang the request forever.
	requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000, throwOnRequestTimeout: true },
});

function normalizeAttachmentName(name: string) {
	const trimmed = name.trim().replaceAll(/[/\\]/g, '-');
	const dotIndex = trimmed.lastIndexOf('.');
	if (dotIndex <= 0) return trimmed.slice(0, MAX_ATTACHMENT_BASENAME_LENGTH);
	return `${trimmed.slice(0, Math.min(dotIndex, MAX_ATTACHMENT_BASENAME_LENGTH))}${trimmed.slice(dotIndex)}`;
}

/**
 * Base service for S3 operations. Extend it and pass the entity's top-level folder to `super()`.
 */
export class S3BaseService {
	protected readonly logger = new Logger(S3BaseService.name);
	protected readonly defaultFolderPath: string;

	public constructor(defaultFolderPath: S3FolderPath = '') {
		this.defaultFolderPath = formatFolderPath(defaultFolderPath);
	}

	public buildS3Key(key: string, folderPath?: S3FolderPath) {
		const folder = folderPath ? formatFolderPath(folderPath) : this.defaultFolderPath;
		return `${getS3EnvPrefix()}${folder}${key}`.replaceAll(/\s+/g, '+').toLowerCase();
	}

	public buildPublicS3Url(fullKey: string) {
		return `https://${bucketName}.s3.${process.env.AWS_REGION}.amazonaws.com/${s3KeyToPublicPath(fullKey)}`;
	}

	/**
	 * Whether `url` is this bucket's public URL of an object under `key/`, e.g. one of a user's own uploads.
	 */
	public isOwnS3Url(url: string, key: string, folderPath?: S3FolderPath) {
		return (
			URL.canParse(url) && new URL(url).href.startsWith(this.buildPublicS3Url(this.buildS3Key(`${key}/`, folderPath)))
		);
	}

	/**
	 * Upload a file to S3. Images are re-encoded to WebP, so only what sharp can decode is ever stored; other
	 * files are served as downloads. The returned url carries a `?v=` upload timestamp.
	 */
	public async uploadToS3(key: string, body: Buffer, folderPath?: S3FolderPath) {
		let fullKey = this.buildS3Key(key, folderPath);
		if (!S3CommonUploadRegex.test(fullKey)) throw new BadRequestException('Unsupported file type.');

		const imageType = IMAGE_EXTENSIONS.find((ext) => fullKey.endsWith(`.${ext}`));
		if (imageType) {
			try {
				body = await convertImageType(body, imageType, 'webp', 99);
			} catch {
				throw new BadRequestException(
					'Could not read the image. Use a jpg, png, webp or heic image under 40 megapixels.',
				);
			}
			fullKey = fullKey.replace(/\.[^.]+$/, '.webp');
		}

		await s3.send(
			new PutObjectCommand({
				Bucket: bucketName,
				Key: fullKey,
				Body: body,
				ContentType: lookup(fullKey) || 'application/octet-stream',
				...(imageType ? {} : { ContentDisposition: 'attachment' }),
			}),
		);

		return {
			key: fullKey,
			size: body.length,
			url: withAttachmentUrlVersion(this.buildPublicS3Url(fullKey), Date.now()),
		};
	}

	/**
	 * Delete every object under a prefix, e.g. all attachments of one entity
	 */
	public async deleteS3Directory(prefix: string, folderPath?: S3FolderPath) {
		const Prefix = this.buildS3Key(prefix, folderPath);
		let ContinuationToken: string | undefined;
		// Both calls cap at 1000 keys, so delete page by page.
		do {
			const page = await s3.send(new ListObjectsV2Command({ Bucket: bucketName, Prefix, ContinuationToken }));
			const keys = (page.Contents ?? []).flatMap(({ Key }) => (Key ? [{ Key }] : []));
			if (keys.length) await s3.send(new DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects: keys } }));
			ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
		} while (ContinuationToken);
	}

	/**
	 * Upload a file sent as base64. `size` is the stored size, so a re-encoded image reports its WebP size.
	 */
	public async uploadAttachment(attachment: AttachmentUpload, key: string, folderPath?: S3FolderPath) {
		try {
			const body = Buffer.from(attachment.buffer.replace(/^data:[^;]+;base64,/, ''), 'base64');
			const { size, url } = await this.uploadToS3(
				`${key}/${normalizeAttachmentName(attachment.name)}`,
				body,
				folderPath,
			);
			return { name: attachment.name.trim(), size, url } satisfies Attachment;
		} catch (error) {
			if (error instanceof HttpException) throw error;
			this.logger.error(`Failed to upload attachment: ${error instanceof Error ? error.stack : String(error)}`);
			throw new InternalServerErrorException('Failed to upload attachment', { cause: error });
		}
	}

	/**
	 * Upload a new attachment, or keep one of `current` when its url is sent back. Name and size always come
	 * from the stored attachment, never the client, so a url that isn't one of `current` is rejected.
	 */
	public async processAttachment(
		attachment: AttachmentInput,
		key: string,
		folderPath?: S3FolderPath,
		current: Attachment[] = [],
	) {
		if (typeof attachment !== 'string') return this.uploadAttachment(attachment, key, folderPath);

		const sentKey = s3UrlToKey(attachment);
		const kept = current.find(({ url }) => s3UrlToKey(url) === sentKey);
		if (!kept) {
			throw new BadRequestException('Attachments must be uploaded as files or be one of the current attachments.');
		}
		return kept;
	}

	public async processAttachments(
		attachments: AttachmentInput[],
		key: string,
		folderPath?: S3FolderPath,
		current: Attachment[] = [],
	) {
		return Promise.all(
			attachments.map(async (attachment, index) =>
				this.processAttachment(attachment, `${key}/${index}`, folderPath, current),
			),
		);
	}

	/**
	 * Upload the new attachments, then delete the old files that are no longer referenced
	 */
	public async updateAttachments(
		attachments: AttachmentInput[],
		current: Attachment[],
		key: string,
		folderPath?: S3FolderPath,
	) {
		const updated = await this.processAttachments(attachments, key, folderPath, current);
		await this.deleteRemovedAttachments(
			current.map(({ url }) => url),
			updated.map(({ url }) => url),
			key,
			folderPath,
		);
		return updated;
	}

	/**
	 * Compares by object key, so a re-uploaded file with the same name but a new `?v=` is kept.
	 * Only deletes objects under `key`, since stored urls may be client-supplied.
	 */
	public async deleteRemovedAttachments(oldUrls: string[], newUrls: string[], key: string, folderPath?: S3FolderPath) {
		const ownPrefix = this.buildS3Key(`${key}/`, folderPath);
		const keptKeys = new Set(newUrls.map(s3UrlToKey));
		const removed = oldUrls.map(s3UrlToKey).filter((oldKey) => oldKey.startsWith(ownPrefix) && !keptKeys.has(oldKey));
		if (!removed.length) return;

		try {
			await s3.send(
				new DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects: removed.map((Key) => ({ Key })) } }),
			);
		} catch (error) {
			this.logger.error(
				`Failed to delete removed attachments: ${error instanceof Error ? error.stack : String(error)}`,
			);
		}
	}
}
