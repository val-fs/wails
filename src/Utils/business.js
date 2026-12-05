import Boom from '@hapi/boom';
import * as nodeCrypto from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import * as WABinary from '../WABinary/index.js';
import * as generics from './generics.js';
import * as messagesMedia from './messages-media.js';
export { uploadingNecessaryImages, parseProductNode, toProductNode, parseOrderDetailsNode, parseCollectionsNode, parseCatalogNode, uploadingNecessaryImagesOfProduct };

const parseCatalogNode = node => {
	const catalogNode = WABinary.getBinaryNodeChild(node, 'product_catalog');
	const products = WABinary.getBinaryNodeChildren(catalogNode, 'product').map(parseProductNode);
	const paging = WABinary.getBinaryNodeChild(catalogNode, 'paging');
	return {
		products,
		nextPageCursor: paging ? WABinary.getBinaryNodeChildString(paging, 'after') : undefined
	};
};

const parseCollectionsNode = node => {
	const collectionsNode = WABinary.getBinaryNodeChild(node, 'collections');
	const collections = WABinary.getBinaryNodeChildren(collectionsNode, 'collection').map(collectionNode => {
		const id = WABinary.getBinaryNodeChildString(collectionNode, 'id');
		const name = WABinary.getBinaryNodeChildString(collectionNode, 'name');
		const products = WABinary.getBinaryNodeChildren(collectionNode, 'product').map(parseProductNode);
		return {
			id,
			name,
			products,
			status: parseStatusInfo(collectionNode)
		};
	});
	return {
		collections
	};
};

const parseOrderDetailsNode = node => {
	const orderNode = WABinary.getBinaryNodeChild(node, 'order');
	const products = WABinary.getBinaryNodeChildren(orderNode, 'product').map(productNode => {
		const imageNode = WABinary.getBinaryNodeChild(productNode, 'image');
		return {
			id: WABinary.getBinaryNodeChildString(productNode, 'id'),
			name: WABinary.getBinaryNodeChildString(productNode, 'name'),
			imageUrl: WABinary.getBinaryNodeChildString(imageNode, 'url'),
			price: +WABinary.getBinaryNodeChildString(productNode, 'price'),
			currency: WABinary.getBinaryNodeChildString(productNode, 'currency'),
			quantity: +WABinary.getBinaryNodeChildString(productNode, 'quantity')
		};
	});
	const priceNode = WABinary.getBinaryNodeChild(orderNode, 'price');
	const orderDetails = {
		price: {
			total: +WABinary.getBinaryNodeChildString(priceNode, 'total'),
			currency: WABinary.getBinaryNodeChildString(priceNode, 'currency')
		},
		products
	};
	return orderDetails;
};

const toProductNode = (productId, product) => {
	const attrs = {};
	const content = [];
	if (typeof productId !== 'undefined') {
		content.push({
			tag: 'id',
			attrs: {},
			content: Buffer.from(productId)
		});
	}
	if (typeof product.name !== 'undefined') {
		content.push({
			tag: 'name',
			attrs: {},
			content: Buffer.from(product.name)
		});
	}
	if (typeof product.description !== 'undefined') {
		content.push({
			tag: 'description',
			attrs: {},
			content: Buffer.from(product.description)
		});
	}
	if (typeof product.retailerId !== 'undefined') {
		content.push({
			tag: 'retailer_id',
			attrs: {},
			content: Buffer.from(product.retailerId)
		});
	}
	if (product.images.length) {
		content.push({
			tag: 'media',
			attrs: {},
			content: product.images.map(img => {
				if (!('url' in img)) {
					throw new Boom.Boom('Expected img for product to already be uploaded', { statusCode: 400 });
				}
				return {
					tag: 'image',
					attrs: {},
					content: [
						{
							tag: 'url',
							attrs: {},
							content: Buffer.from(img.url.toString())
						}
					]
				};
			})
		});
	}
	if (typeof product.price !== 'undefined') {
		content.push({
			tag: 'price',
			attrs: {},
			content: Buffer.from(product.price.toString())
		});
	}
	if (typeof product.currency !== 'undefined') {
		content.push({
			tag: 'currency',
			attrs: {},
			content: Buffer.from(product.currency)
		});
	}
	if ('originCountryCode' in product) {
		if (typeof product.originCountryCode === 'undefined') {
			attrs['compliance_category'] = 'COUNTRY_ORIGIN_EXEMPT';
		} else {
			content.push({
				tag: 'compliance_info',
				attrs: {},
				content: [
					{
						tag: 'country_code_origin',
						attrs: {},
						content: Buffer.from(product.originCountryCode)
					}
				]
			});
		}
	}
	if (typeof product.isHidden !== 'undefined') {
		attrs['is_hidden'] = product.isHidden.toString();
	}
	const node = {
		tag: 'product',
		attrs,
		content
	};
	return node;
};

const parseProductNode = productNode => {
	const isHidden = productNode.attrs.is_hidden === 'true';
	const id = WABinary.getBinaryNodeChildString(productNode, 'id');
	const mediaNode = WABinary.getBinaryNodeChild(productNode, 'media');
	const statusInfoNode = WABinary.getBinaryNodeChild(productNode, 'status_info');
	const product = {
		id,
		imageUrls: parseImageUrls(mediaNode),
		reviewStatus: {
			whatsapp: WABinary.getBinaryNodeChildString(statusInfoNode, 'status')
		},
		availability: 'in stock',
		name: WABinary.getBinaryNodeChildString(productNode, 'name'),
		retailerId: WABinary.getBinaryNodeChildString(productNode, 'retailer_id'),
		url: WABinary.getBinaryNodeChildString(productNode, 'url'),
		description: WABinary.getBinaryNodeChildString(productNode, 'description'),
		price: +WABinary.getBinaryNodeChildString(productNode, 'price'),
		currency: WABinary.getBinaryNodeChildString(productNode, 'currency'),
		isHidden
	};
	return product;
};

async function uploadingNecessaryImagesOfProduct(product, waUploadToServer, timeoutMs = 30000) {
	product = {
		...product,
		images: product.images
			? await (0, uploadingNecessaryImages)(product.images, waUploadToServer, timeoutMs)
			: product.images
	};
	return product;
}

const uploadingNecessaryImages = async (images, waUploadToServer, timeoutMs = 30000) => {
	const results = await Promise.all(
		images.map(async img => {
			if ('url' in img) {
				const url = img.url.toString();
				if (url.includes('.whatsapp.net')) {
					return { url };
				}
			}
			const { stream } = await messagesMedia.getStream(img);
			const hasher = nodeCrypto.createHash('sha256');
			const filePath = nodePath.join(nodeOs.tmpdir(), 'img' + generics.generateMessageIDV2());
			const encFileWriteStream = nodeFs.createWriteStream(filePath);
			for await (const block of stream) {
				hasher.update(block);
				encFileWriteStream.write(block);
			}
			const sha = hasher.digest('base64');
			const { directPath } = await waUploadToServer(filePath, {
				mediaType: 'product-catalog-image',
				fileEncSha256B64: sha,
				timeoutMs
			});
			await nodeFs.promises.unlink(filePath).catch(() => {});
			return { url: messagesMedia.getUrlFromDirectPath(directPath) };
		})
	);
	return results;
};

const parseImageUrls = mediaNode => {
	const imgNode = WABinary.getBinaryNodeChild(mediaNode, 'image');
	return {
		requested: WABinary.getBinaryNodeChildString(imgNode, 'request_image_url'),
		original: WABinary.getBinaryNodeChildString(imgNode, 'original_image_url')
	};
};
const parseStatusInfo = mediaNode => {
	const node = WABinary.getBinaryNodeChild(mediaNode, 'status_info');
	return {
		status: WABinary.getBinaryNodeChildString(node, 'status'),
		canAppeal: WABinary.getBinaryNodeChildString(node, 'can_appeal') === 'true'
	};
};
