// Worker-compatible Twitter web API utils
// Replaces utils.ts which uses undici CookieAgent (not supported in CF Workers)

import queryString from 'query-string';

import { config } from '@/config';
import ConfigNotFoundError from '@/errors/types/config-not-found';
import cache from '@/utils/cache';
import logger from '@/utils/logger';
import ofetch from '@/utils/ofetch';

import { baseUrl, bearerToken, gqlFeatures, gqlMap, thirdPartySupportedAPI } from './constants';

let authTokenIndex = 0;

// Simple cookie parser from Set-Cookie header string
const parseCookiesFromHeader = (header: string): Record<string, string> => {
    const cookies: Record<string, string> = {};
    // Set-Cookie headers can be joined by comma+space or newline
    // But typically each set-cookie is separate
    const match = header.match(/^([^=]+)=([^;]*)/);
    if (match) {
        cookies[match[1].trim()] = match[2].trim();
    }
    return cookies;
};

// Generate a random hex string for ct0 CSRF token
const generateCt0 = (): string => {
    const array = new Uint8Array(16);
    crypto.getRandomValues(array);
    return Array.from(array, (b) => b.toString(16).padStart(2, '0')).join('');
};

const token2Cookie = async (token: string) => {
    const cacheKey = `twitter:cookie:${token}`;
    const c = await cache.get(cacheKey);
    if (c) {
        try {
            return JSON.parse(c);
        } catch {
            return null;
        }
    }

    try {
        // Try to visit x.com with auth_token to obtain ct0 and other cookies
        const response = await fetch('https://x.com', {
            headers: {
                Cookie: `auth_token=${token}`,
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            },
            redirect: 'manual',
        });

        // Parse Set-Cookie headers - try getAll first (CF Workers supports it), then fall back
        const allCookies: Record<string, string> = {};
        const setCookieRaw = response.headers.get('set-cookie') || '';

        if (typeof (response.headers as any).getAll === 'function') {
            const headers = (response.headers as any).getAll('set-cookie') as string[];
            for (const h of headers) {
                Object.assign(allCookies, parseCookiesFromHeader(h));
            }
        } else if (setCookieRaw) {
            // Fallback: parse joined set-cookie header
            // Multiple set-cookie headers are sometimes joined with ', ' by proxies
            const parts = setCookieRaw.split(/,\s*(?=[A-Za-z_]+=)/);
            for (const part of parts) {
                Object.assign(allCookies, parseCookiesFromHeader(part));
            }
        }

        // Build cookie jar
        const cookieJar: Record<string, string> = {
            auth_token: token,
            ...allCookies,
        };

        // If ct0 not obtained from server, generate one
        // Twitter's ct0 CSRF just needs to match between cookie and x-csrf-token header
        if (cookieJar.ct0) {
            logger.debug(`twitter debug: got ct0 cookie from server for token ${token}: ${cookieJar.ct0.slice(0, 20)}...`);
        } else {
            cookieJar.ct0 = generateCt0();
            logger.debug(`twitter debug: generated ct0 for token ${token}: ${cookieJar.ct0.slice(0, 20)}...`);
        }

        await cache.set(cacheKey, JSON.stringify(cookieJar), config.cache.contentExpire);
        return cookieJar;
    } catch (error) {
        logger.error(`twitter debug: token2Cookie failed for token ${token}:`, error);
        // Even on failure, try with just auth_token and generated ct0
        const fallbackJar = {
            auth_token: token,
            ct0: generateCt0(),
        };
        logger.debug(`twitter debug: using fallback cookie jar with generated ct0`);
        await cache.set(cacheKey, JSON.stringify(fallbackJar), 300); // shorter cache for fallback
        return fallbackJar;
    }
};

const lockPrefix = 'twitter:lock-token1:';

const getAuth = async (retry: number) => {
    if (config.twitter.authToken && retry > 0) {
        const index = authTokenIndex++ % config.twitter.authToken.length;
        const token = config.twitter.authToken[index];
        const lock = await cache.get(`${lockPrefix}${token}`, false);
        if (lock) {
            logger.debug(`twitter debug: twitter cookie for token ${token} is locked, retry: ${retry}`);
            await new Promise((resolve) => setTimeout(resolve, Math.random() * 500 + 500));
            return await getAuth(retry - 1);
        } else {
            logger.debug(`twitter debug: lock twitter cookie for token ${token}`);
            await cache.set(`${lockPrefix}${token}`, '1', 20);
            return {
                token,
                username: config.twitter.username?.[index],
                password: config.twitter.password?.[index],
                authenticationSecret: config.twitter.authenticationSecret?.[index],
            };
        }
    }
};

const formatCookieString = (cookies: Record<string, string>): string =>
    Object.entries(cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');

export const twitterGot = async (
    url: string,
    params: Record<string, any>,
    options?: {
        allowNoAuth?: boolean;
    }
) => {
    const auth = await getAuth(30);

    if (!auth && !options?.allowNoAuth) {
        throw new ConfigNotFoundError('No valid Twitter token found');
    }

    const requestUrl = `${url}?${queryString.stringify(params)}`;

    let cookies: Record<string, string> | null = null;

    if (auth?.token) {
        cookies = await token2Cookie(auth.token);
        if (!cookies) {
            throw new ConfigNotFoundError(`Twitter cookie for token ${auth.token.replace(/(\w{8})(\w+)/, (_, v1, v2) => v1 + '*'.repeat(v2.length))} is not valid`);
        }
    } else if (!options?.allowNoAuth) {
        throw new ConfigNotFoundError('No valid Twitter token found');
    }

    const headers: Record<string, string> = {
        authority: 'x.com',
        accept: '*/*',
        'accept-language': 'en-US,en;q=0.9',
        authorization: bearerToken,
        'cache-control': 'no-cache',
        'content-type': 'application/json',
        dnt: '1',
        pragma: 'no-cache',
        referer: 'https://x.com/',
        'x-twitter-active-user': 'yes',
        'x-twitter-client-language': 'en',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };

    if (cookies) {
        headers.Cookie = formatCookieString(cookies);
        headers['x-csrf-token'] = cookies.ct0 || '';
        headers['x-twitter-auth-type'] = 'OAuth2Session';
    }

    const response = await ofetch.raw(requestUrl, {
        retry: 0,
        headers,
        onResponse: async ({ response }) => {
            const remaining = response.headers.get('x-rate-limit-remaining');
            const remainingInt = Number.parseInt(remaining || '0');
            const reset = response.headers.get('x-rate-limit-reset');
            logger.debug(`twitter debug: twitter rate limit remaining for token ${auth?.token} is ${remaining} and reset at ${reset}, status: ${response.status}`);
            if (auth) {
                if (remaining && remainingInt < 2 && reset) {
                    const resetTime = new Date(Number.parseInt(reset) * 1000);
                    const delay = (resetTime.getTime() - Date.now()) / 1000;
                    logger.debug(`twitter debug: twitter rate limit exceeded for token ${auth.token} with status ${response.status}, will unlock after ${delay}s`);
                    await cache.set(`${lockPrefix}${auth.token}`, '1', Math.ceil(delay) * 2);
                } else if (response.status === 429 || JSON.stringify(response._data?.data) === '{"user":{}}') {
                    logger.debug(`twitter debug: twitter rate limit exceeded for token ${auth.token} with status ${response.status}`);
                    await cache.set(`${lockPrefix}${auth.token}`, '1', 2000);
                } else if (response.status === 403 || response.status === 401) {
                    // Invalidate cached cookies and lock token
                    logger.warn(`twitter debug: twitter 403/401 for token ${auth.token}, invalidating cookie cache`);
                    await cache.set(`twitter:cookie:${auth.token}`, '', 1);
                    await cache.set(`${lockPrefix}${auth.token}`, '1', 600);
                } else {
                    logger.debug(`twitter debug: unlock twitter cookie with success for token ${auth.token}`);
                    await cache.set(`${lockPrefix}${auth.token}`, '', 1);
                }
            }
        },
    });

    if (auth?.token && cookies) {
        // Update cookies if response set new ones
        const newSetCookies = response.headers.getAll?.('set-cookie') || [];
        if (newSetCookies.length > 0) {
            const newCookies = parseCookies(newSetCookies);
            const updatedCookies = { ...cookies, ...newCookies };
            await cache.set(`twitter:cookie:${auth.token}`, JSON.stringify(updatedCookies), config.cache.contentExpire);
        }
    }

    return response._data;
};

export const paginationTweets = async (endpoint: string, userId: number | undefined, variables: Record<string, any>, path?: string[]) => {
    const params = {
        variables: JSON.stringify({ ...variables, userId }),
        features: JSON.stringify(gqlFeatures[endpoint]),
    };

    const fetchData = async () => {
        if (config.twitter.thirdPartyApi && thirdPartySupportedAPI.includes(endpoint)) {
            const { data } = await ofetch(`${config.twitter.thirdPartyApi}${gqlMap[endpoint]}`, {
                method: 'GET',
                params,
                headers: {
                    'accept-encoding': 'gzip',
                },
            });
            return data;
        }
        const { data } = await twitterGot(baseUrl + gqlMap[endpoint], params);
        return data;
    };

    const getInstructions = (data: any) => {
        if (path) {
            let instructions = data;
            for (const p of path) {
                instructions = instructions[p];
            }
            return instructions.instructions;
        }

        const userResult = data?.user?.result;
        const timeline = userResult?.timeline?.timeline || userResult?.timeline?.timeline_v2 || userResult?.timeline_v2?.timeline;
        const instructions = timeline?.instructions;
        if (!instructions) {
            logger.debug(`twitter debug: instructions not found in data: ${JSON.stringify(data)}`);
        }
        return instructions;
    };

    const data = await fetchData();
    const instructions = getInstructions(data);
    if (!instructions) {
        return [];
    }

    const moduleItems = instructions.find((i: any) => i.type === 'TimelineAddToModule')?.moduleItems;
    const entries = instructions.find((i: any) => i.type === 'TimelineAddEntries')?.entries;
    const gridEntries = entries?.find((i: any) => i.entryId === 'profile-grid-0')?.content?.items;

    return gridEntries || moduleItems || entries || [];
};

export function gatherLegacyFromData(entries: any[], filterNested?: string[], userId?: number | string) {
    const tweets: any[] = [];
    const filteredEntries: any[] = [];
    for (const entry of entries) {
        const entryId = entry.entryId;
        if (entryId) {
            if (entryId.startsWith('tweet-')) {
                filteredEntries.push(entry);
            } else if (entryId.startsWith('profile-grid-0-tweet-')) {
                filteredEntries.push(entry);
            }
            if (filterNested && filterNested.some((f: string) => entryId.startsWith(f))) {
                filteredEntries.push(...entry.content.items);
            }
        }
    }
    for (const entry of filteredEntries) {
        if (entry.entryId) {
            const content = entry.content || entry.item;
            let tweet = content?.content?.tweetResult?.result || content?.itemContent?.tweet_results?.result;
            if (tweet && tweet.tweet) {
                tweet = tweet.tweet;
            }
            if (tweet) {
                const retweet = tweet.legacy?.retweeted_status_result?.result;
                for (const t of [tweet, retweet]) {
                    if (!t?.legacy) {
                        continue;
                    }
                    t.legacy.user = t.core?.user_result?.result?.legacy || t.core?.user_results?.result?.legacy;
                    if (t.legacy.user && t.core?.user_results?.result?.core) {
                        const coreUser = t.core.user_results.result.core;
                        if (coreUser.name) {
                            t.legacy.user.name = coreUser.name;
                        }
                        if (coreUser.screen_name) {
                            t.legacy.user.screen_name = coreUser.screen_name;
                        }
                    }
                    t.legacy.id_str = t.rest_id;
                    const quote = t.quoted_status_result?.result?.tweet || t.quoted_status_result?.result;
                    if (quote) {
                        t.legacy.quoted_status = quote.legacy;
                        t.legacy.quoted_status.user = quote.core.user_result?.result?.legacy || quote.core.user_results?.result?.legacy;
                        if (t.legacy.quoted_status.user && quote.core?.user_results?.result?.core) {
                            const quoteCoreUser = quote.core.user_results.result.core;
                            if (quoteCoreUser.name) {
                                t.legacy.quoted_status.user.name = quoteCoreUser.name;
                            }
                            if (quoteCoreUser.screen_name) {
                                t.legacy.quoted_status.user.screen_name = quoteCoreUser.screen_name;
                            }
                        }
                    }
                    if (t.note_tweet) {
                        const tmp = t.note_tweet.note_tweet_results.result;
                        t.legacy.entities.hashtags = tmp.entity_set.hashtags;
                        t.legacy.entities.symbols = tmp.entity_set.symbols;
                        t.legacy.entities.urls = tmp.entity_set.urls;
                        t.legacy.entities.user_mentions = tmp.entity_set.user_mentions;
                        t.legacy.full_text = tmp.text;
                    }
                }
                const legacy = tweet.legacy;
                if (legacy) {
                    if (retweet) {
                        legacy.retweeted_status = retweet.legacy;
                    }
                    if (userId === undefined || legacy.user_id_str === userId + '') {
                        tweets.push(legacy);
                    }
                }
            }
        }
    }

    return tweets;
}
