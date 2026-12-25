import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitiseLessonContents, validateLessonContents } from '../../services/lessonContent';
import type { LessonContent } from '../../contracts/lesson-content';
import { buildTextLessonPreview } from '../../services/textLessonPreview';

const adminId = '406ba000-0000-4000-a000-000000000025';
const otherId = '406ba000-0000-4000-a000-000000000026';
const url = `/api/admin-course-media/${adminId}/assets/2c55bd9f-1130-4fe9-8d8c-30e71a5c47de`;
const contents: LessonContent[] = [{id:'content-1',title:'Video',type:'video',mode:'lecture',url,nodes:[]}];
const mirror = {origin:'admin' as const,adminCourseId:adminId};

test('mirror media survives preview and entitled read, while writes and other courses reject it', () => {
  assert.equal(buildTextLessonPreview({body:'',contents},'course-slug',false,mirror).contents[0]?.url,url);
  assert.equal(buildTextLessonPreview({body:'',contents},'course-slug',true,mirror).contents[0]?.url,url);
  assert.equal(sanitiseLessonContents(contents,'course-slug',mirror)[0]?.url,url);
  assert.deepEqual(sanitiseLessonContents(contents,'course-slug'),[]);
  assert.deepEqual(sanitiseLessonContents(contents,'course-slug',{origin:'local',adminCourseId:adminId}),[]);
  assert.deepEqual(sanitiseLessonContents(contents,'course-slug',{origin:'admin',adminCourseId:otherId}),[]);
  assert.deepEqual(sanitiseLessonContents([{...contents[0],url:url+'?x=1'}],'course-slug',mirror),[]);
  assert.throws(() => validateLessonContents(contents,'course-slug'));
});

test('mirror media preserves only a supported language selector in its URL', () => {
  const localized = `${url}?language=zh-CN`;
  const localizedContent = [{ ...contents[0]!, url: localized }];
  assert.equal(sanitiseLessonContents(localizedContent,'course-slug',mirror)[0]?.url,localized);
  assert.deepEqual(sanitiseLessonContents([{...contents[0]!,url:`${url}?language=zh-CN&x=1`}],'course-slug',mirror),[]);
});

test('enabled preview keeps split text points that share an identical exhibit node', () => {
  const exhibit = { id: 'shared-exhibit', title: 'Diagram', type: 'image' as const, triggerTime: 0, url };
  const split: LessonContent[] = [
    { id: 'L001-text-T1', title: 'One', type: 'text', mode: 'lecture', html: '<div data-exhibit-card="shared-exhibit"></div><p>One</p>', nodes: [exhibit] },
    { id: 'L001-text-T2', title: 'Two', type: 'text', mode: 'lecture', html: '<div data-exhibit-card="shared-exhibit"></div><p>Two</p>', nodes: [{ ...exhibit }] },
  ];
  const preview = buildTextLessonPreview({ body: '', contents: split }, 'course-slug', true, mirror);
  assert.deepEqual(preview.contents.map(item => item.id), ['L001-text-T1', 'L001-text-T2']);
  for (const item of preview.contents) {
    assert.deepEqual(item.nodes.map(node => node.id), ['shared-exhibit']);
    assert.match(item.html!, /data-exhibit-card="shared-exhibit"/);
  }
});
