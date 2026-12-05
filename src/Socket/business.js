import * as Utils from './utils.js';
import * as business from '../Utils/business.js';
import * as WABinary from '../WABinary/index.js';
import * as genericUtils from '../WABinary/generic-utils.js';
import * as messagesRecv from './messages-recv.js';
import * as mex from './mex.js';
export { makeBusinessSocket };

const CATALOG_MEX_QUERY_IDS = {
	CREATE_CATALOG: '29232780583035464',
	CREATE_COLLECTION: '29361942130088470',
	UPDATE_COLLECTION: '24486970300891371',
	DELETE_COLLECTIONS: '29970196299234260',
	APPEAL_PRODUCT: '29276343172013990',
	APPEAL_COLLECTION: '9971242039605207'
};
const makeBusinessSocket = config => {
	const sock = messagesRecv.makeMessagesRecvSocket(config);
	const { authState, query, waUploadToServer, generateMessageTag } = sock;
	const mexQuery = (variables, queryId, dataPath) =>
		mex.executeWMexQuery(variables, queryId, dataPath, query, generateMessageTag);
	const updateBussinesProfile = async args => {
		const node = [];
		const simpleFields = ['address', 'email', 'description'];
		node.push(
			...simpleFields
				.filter(key => args[key] !== undefined && args[key] !== null)
				.map(key => ({
					tag: key,
					attrs: {},
					content: args[key]
				}))
		);
		if (args.websites !== undefined) {
			node.push(
				...args.websites.map(website => ({
					tag: 'website',
					attrs: {},
					content: website
				}))
			);
		}
		if (args.hours !== undefined) {
			node.push({
				tag: 'business_hours',
				attrs: { timezone: args.hours.timezone },
				content: args.hours.days.map(dayConfig => {
					const base = {
						tag: 'business_hours_config',
						attrs: {
							day_of_week: dayConfig.day,
							mode: dayConfig.mode
						}
					};
					if (dayConfig.mode === 'specific_hours') {
						return {
							...base,
							attrs: {
								...base.attrs,
								open_time: dayConfig.openTimeInMinutes,
								close_time: dayConfig.closeTimeInMinutes
							}
						};
					}
					return base;
				})
			});
		}
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz'
			},
			content: [
				{
					tag: 'business_profile',
					attrs: {
						v: '3',
						mutation_type: 'delta'
					},
					content: node
				}
			]
		});
		return result;
	};
	const updateCoverPhoto = async photo => {
		const { fileSha256, filePath } = await Utils.getRawMediaUploadData(photo, 'biz-cover-photo');
		const fileSha256B64 = fileSha256.toString('base64');
		const { meta_hmac, fbid, ts } = await waUploadToServer(filePath, {
			fileEncSha256B64: fileSha256B64,
			mediaType: 'biz-cover-photo'
		});
		await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz'
			},
			content: [
				{
					tag: 'business_profile',
					attrs: {
						v: '3',
						mutation_type: 'delta'
					},
					content: [
						{
							tag: 'cover_photo',
							attrs: { id: String(fbid), op: 'update', token: meta_hmac, ts: String(ts) }
						}
					]
				}
			]
		});
		return fbid;
	};
	const removeCoverPhoto = async id => {
		return await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz'
			},
			content: [
				{
					tag: 'business_profile',
					attrs: {
						v: '3',
						mutation_type: 'delta'
					},
					content: [
						{
							tag: 'cover_photo',
							attrs: { op: 'delete', id }
						}
					]
				}
			]
		});
	};
	const getCatalog = async ({ jid, limit, cursor }) => {
		jid = jid || authState.creds.me?.id;
		jid = WABinary.jidNormalizedUser(jid);
		const queryParamNodes = [
			{
				tag: 'limit',
				attrs: {},
				content: Buffer.from((limit || 10).toString())
			},
			{
				tag: 'width',
				attrs: {},
				content: Buffer.from('100')
			},
			{
				tag: 'height',
				attrs: {},
				content: Buffer.from('100')
			}
		];
		if (cursor) {
			queryParamNodes.push({
				tag: 'after',
				attrs: {},
				content: cursor
			});
		}
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'get',
				xmlns: 'w:biz:catalog'
			},
			content: [
				{
					tag: 'product_catalog',
					attrs: {
						jid,
						allow_shop_source: 'true'
					},
					content: queryParamNodes
				}
			]
		});
		return business.parseCatalogNode(result);
	};
	const getCollections = async (jid, limit = 51) => {
		jid = jid || authState.creds.me?.id;
		jid = WABinary.jidNormalizedUser(jid);
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'get',
				xmlns: 'w:biz:catalog',
				smax_id: '35'
			},
			content: [
				{
					tag: 'collections',
					attrs: {
						biz_jid: jid
					},
					content: [
						{
							tag: 'collection_limit',
							attrs: {},
							content: Buffer.from(limit.toString())
						},
						{
							tag: 'item_limit',
							attrs: {},
							content: Buffer.from(limit.toString())
						},
						{
							tag: 'width',
							attrs: {},
							content: Buffer.from('100')
						},
						{
							tag: 'height',
							attrs: {},
							content: Buffer.from('100')
						}
					]
				}
			]
		});
		return business.parseCollectionsNode(result);
	};
	const getOrderDetails = async (orderId, tokenBase64) => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'get',
				xmlns: 'fb:thrift_iq',
				smax_id: '5'
			},
			content: [
				{
					tag: 'order',
					attrs: {
						op: 'get',
						id: orderId
					},
					content: [
						{
							tag: 'image_dimensions',
							attrs: {},
							content: [
								{
									tag: 'width',
									attrs: {},
									content: Buffer.from('100')
								},
								{
									tag: 'height',
									attrs: {},
									content: Buffer.from('100')
								}
							]
						},
						{
							tag: 'token',
							attrs: {},
							content: Buffer.from(tokenBase64)
						}
					]
				}
			]
		});
		return business.parseOrderDetailsNode(result);
	};

	const getLinkedAccounts = async () => {
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, type: 'get', xmlns: 'fb:thrift_iq', smax_id: '42' },
			content: [{ tag: 'linked_accounts', attrs: {} }]
		});
		const fbPage = WABinary.getBinaryNodeChild(result, 'fb_page');
		if (!fbPage) return undefined;
		const button = WABinary.getBinaryNodeChild(fbPage, 'whatsapp_as_page_button');
		return { pageInfo: fbPage.attrs, linkState: button?.attrs?.state, node: fbPage };
	};

	const getBusinessEligibility = async (features = {}) => {
		const attrs = {};
		if (features.metaVerified !== undefined) attrs.meta_verified = String(features.metaVerified);
		if (features.marketingMessages !== undefined) attrs.marketing_messages = String(features.marketingMessages);
		if (features.genai !== undefined) attrs.genai = String(features.genai);
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, type: 'get', xmlns: 'w:biz', smax_id: '139' },
			content: [{ tag: 'features', attrs }]
		});
		const mv = WABinary.getBinaryNodeChild(result, 'meta_verified');
		return mv ? { status: mv.attrs?.status, ...mv.attrs } : undefined;
	};
	const productUpdate = async (productId, update) => {
		update = await business.uploadingNecessaryImagesOfProduct(update, waUploadToServer);
		const editNode = business.toProductNode(productId, update);
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz:catalog'
			},
			content: [
				{
					tag: 'product_catalog_edit',
					attrs: { v: '1' },
					content: [
						editNode,
						{
							tag: 'width',
							attrs: {},
							content: '100'
						},
						{
							tag: 'height',
							attrs: {},
							content: '100'
						}
					]
				}
			]
		});
		const productCatalogEditNode = genericUtils.getBinaryNodeChild(result, 'product_catalog_edit');
		const productNode = genericUtils.getBinaryNodeChild(productCatalogEditNode, 'product');
		return business.parseProductNode(productNode);
	};
	const productCreate = async create => {

		create.isHidden = !!create.isHidden;
		create = await business.uploadingNecessaryImagesOfProduct(create, waUploadToServer);
		const createNode = business.toProductNode(undefined, create);
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz:catalog'
			},
			content: [
				{
					tag: 'product_catalog_add',
					attrs: { v: '1' },
					content: [
						createNode,
						{
							tag: 'width',
							attrs: {},
							content: '100'
						},
						{
							tag: 'height',
							attrs: {},
							content: '100'
						}
					]
				}
			]
		});
		const productCatalogAddNode = genericUtils.getBinaryNodeChild(result, 'product_catalog_add');
		const productNode = genericUtils.getBinaryNodeChild(productCatalogAddNode, 'product');
		return business.parseProductNode(productNode);
	};
	const productDelete = async productIds => {
		const result = await query({
			tag: 'iq',
			attrs: {
				to: WABinary.S_WHATSAPP_NET,
				type: 'set',
				xmlns: 'w:biz:catalog'
			},
			content: [
				{
					tag: 'product_catalog_delete',
					attrs: { v: '1' },
					content: productIds.map(id => ({
						tag: 'product',
						attrs: {},
						content: [
							{
								tag: 'id',
								attrs: {},
								content: Buffer.from(id)
							}
						]
					}))
				}
			]
		});
		const productCatalogDelNode = genericUtils.getBinaryNodeChild(result, 'product_catalog_delete');
		return {
			deleted: +(productCatalogDelNode?.attrs.deleted_count || 0)
		};
	};

	const catalogCreate = async input => {
		return mexQuery({ input }, CATALOG_MEX_QUERY_IDS.CREATE_CATALOG, 'xfb_whatsapp_catalog_create');
	};

	const collectionCreate = async input => {
		return mexQuery({ input }, CATALOG_MEX_QUERY_IDS.CREATE_COLLECTION, 'xfb_whatsapp_catalog_create_collection');
	};

	const collectionUpdate = async input => {
		return mexQuery({ input }, CATALOG_MEX_QUERY_IDS.UPDATE_COLLECTION, 'xfb_whatsapp_catalog_update_collection');
	};

	const collectionsDelete = async input => {
		return mexQuery({ input }, CATALOG_MEX_QUERY_IDS.DELETE_COLLECTIONS, 'xfb_whatsapp_catalog_delete_collections');
	};

	const productAppeal = async input => {
		return mexQuery({ input }, CATALOG_MEX_QUERY_IDS.APPEAL_PRODUCT, 'xfb_whatsapp_catalog_appeal_product');
	};

	const collectionAppeal = async input => {
		return mexQuery({ input }, CATALOG_MEX_QUERY_IDS.APPEAL_COLLECTION, 'xfb_whatsapp_catalog_appeal_collection');
	};

	const ctwaAdAccountGetAccessTokenAndSessionCookies = async code => {
		const result = await query({
			tag: 'iq',
			attrs: { to: WABinary.S_WHATSAPP_NET, type: 'get', xmlns: 'fb:thrift_iq', smax_id: '104' },
			content: [
				{
					tag: 'parameters',
					attrs: {},
					content: [{ tag: 'code', attrs: {}, content: Buffer.from(code) }]
				}
			]
		});
		return result;
	};
	return {
		...sock,
		logger: config.logger,
		getOrderDetails,
		getLinkedAccounts,
		getBusinessEligibility,
		getCatalog,
		getCollections,
		productCreate,
		productDelete,
		productUpdate,
		catalogCreate,
		collectionCreate,
		collectionUpdate,
		collectionsDelete,
		productAppeal,
		collectionAppeal,
		ctwaAdAccountGetAccessTokenAndSessionCookies,
		updateBussinesProfile,
		updateCoverPhoto,
		removeCoverPhoto
	};
};
