import * as messages from './messages.js';
import * as messagesMedia from './messages-media.js';
export { getUrlInfo };

const THUMBNAIL_WIDTH_PX = 192;

const getCompressedJpegThumbnail = async (url, { thumbnailWidth, fetchOpts }) => {
	const stream = await messagesMedia.getHttpStream(url, fetchOpts);
	const result = await messagesMedia.extractImageThumb(stream, thumbnailWidth);
	return result;
};

const getUrlInfo = async (
	text,
	opts = {
		thumbnailWidth: THUMBNAIL_WIDTH_PX,
		fetchOpts: { timeout: 3000 }
	}
) => {
	try {

		const { getLinkPreview } = await Promise.resolve().then(() => import("link-preview-js"));
		let previewLink = text;
		if (!text.startsWith('https://') && !text.startsWith('http://')) {
			previewLink = 'https://' + previewLink;
		}
		let retries = 0;
		const maxRetry = 5;
		const info = await getLinkPreview(previewLink, {
				timeout: opts.fetchOpts?.timeout ?? opts.fetchOpts?.timeoutMs ?? 3000,
				followRedirects: 'manual',
				handleRedirects: (baseURL, forwardedURL) => {
					const urlObj = new URL(baseURL);
					const forwardedURLObj = new URL(forwardedURL);
					if (retries >= maxRetry) return false;
					const sameHost =
						forwardedURLObj.hostname === urlObj.hostname ||
						forwardedURLObj.hostname === 'www.' + urlObj.hostname ||
						'www.' + forwardedURLObj.hostname === urlObj.hostname;
					if (sameHost) retries++;
					return sameHost;
				},
				headers: opts.fetchOpts?.headers
			});
		if (info && 'title' in info && info.title) {
			const image = Array.isArray(info.images) ? info.images[0] : undefined;
			const urlInfo = {
				'canonical-url': info.url,
				'matched-text': text,
				title: info.title,
				description: info.description,
				originalThumbnailUrl: image
			};
			if (opts.uploadImage && image) {
				const { imageMessage } = await messages.prepareWAMessageMedia(
					{ image: { url: image } },
					{
						upload: opts.uploadImage,
						mediaTypeOverride: 'thumbnail-link',
						options: opts.fetchOpts
					}
				);
				urlInfo.jpegThumbnail = imageMessage?.jpegThumbnail ? Buffer.from(imageMessage.jpegThumbnail) : undefined;
				urlInfo.highQualityThumbnail = imageMessage || undefined;
			} else {
				try {
					urlInfo.jpegThumbnail = image ? (await getCompressedJpegThumbnail(image, opts)).buffer : undefined;
				} catch (error) {
					opts.logger?.debug({ err: error.stack, url: previewLink }, 'error in generating thumbnail');
				}
			}
			return urlInfo;
		}
	} catch (error) {
		if (!String(error?.message ?? error).includes('receive a valid')) {
			throw error;
		}
	}
};
