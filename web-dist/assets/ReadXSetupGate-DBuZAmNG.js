import{i as e}from"./rolldown-runtime-9C0vUP4u.js";import{g as t,h as n,r}from"./index-B89NkmTq.js";import{a as i,n as a}from"./client-S4ENNP8a.js";import{t as o}from"./mail-Bp5f3uEk.js";import{t as s}from"./providerLogos-BgC8slAN.js";import{t as c}from"./Icon-C_hJw45Z.js";import{jt as l}from"./App-BDPK0gsj.js";var u=e(t(),1),d=e(n(),1),f=[`What belief holds our product back that we treat as a law of nature?`,`Which decision would we reverse tomorrow if our customers owned the roadmap?`,`What are we optimizing because it is easy to measure instead of what actually matters?`,`Where does our taste disagree with our metrics, and which one deserves more trust?`,`If a small team rebuilt our category from scratch, what would they refuse to copy?`,`Which promise do we repeat in meetings that a newcomer cannot feel in five minutes?`,`What friction have we normalized simply because we stopped noticing it?`,`Which trade-off are we pretending not to make?`,`What will remain true about the people we serve ten years from now?`],p=[`我们把哪条行业惯例当成铁律，却一直阻碍产品向前？`,`如果用户亲自接管路线图，明天最先推翻的决定是什么？`,`我们正在优化什么「容易衡量」的指标，而不是真正重要的事？`,`当审美判断与数据指标冲突时，此刻更应该相信哪一边？`,`如果一支小团队从零重做这个品类，他们会坚决拒绝抄袭什么？`,`我们在会议里反复强调哪句承诺，却让新用户在五分钟内感受不到？`,`有哪些不必要的摩擦，仅仅因为习以为常而被我们忽略了？`,`我们正在假装自己没有做哪一项关键取舍？`,`十年之后，关于我们服务的这群人，依然不变的真相是什么？`],m=[{bg:`#f4ecc0`,inks:[`#2a5caa`,`#1b1d24`,`#e5b822`],kind:`standard`},{bg:`#cde8d8`,inks:[`#1d7a4a`,`#e86a24`,`#1b1d24`],kind:`standard`},{bg:`#cfe3f5`,inks:[`#1e5aa8`,`#e6b920`,`#1d1f26`],kind:`standard`},{bg:`#f6d4d8`,inks:[`#eb6424`,`#f0c430`,`#1a1b20`],kind:`pink-flame`},{bg:`#d2e4f7`,inks:[`#225cb3`,`#e86c28`],kind:`standard`},{bg:`#f3ebc2`,inks:[`#1b7a48`,`#1c1e24`],kind:`standard`},{bg:`#cbe7db`,inks:[`#245ca8`,`#1b7d4c`,`#1a1c22`],kind:`standard`},{bg:`#cee3f4`,inks:[`#1f58a6`,`#1c855a`],kind:`standard`},{bg:`#f6d5da`,inks:[`#e55d20`],kind:`standard`}],h=9,g=52,_=74,v=52,y=26,b=1920,x=1650,ee=15,S=292,C=408,w=538,T=754,E=150,D=24,O=240,te=29,ne=1/120,k=.08;function A(e,t){return(e%t+t)%t}function re(e,t){let n=A(e,t);return n>t/2&&(n-=t),n}function j(e){let t=e.replace(`#`,``),n=parseInt(t,16);return[n>>16&255,n>>8&255,n&255]}function M(e,t,n){let r=e*374761393+t*668265263+n*0x55fdc781|0;return(((r=(r^r>>13)*0x4bf19f61|0)^r>>16)>>>0)/4294967296}function ie(e,t,n,r,i){let a=Math.min(Math.max(i,0),.1);for(;a>0;){let i=Math.min(a,ne),o=-n*(e.x-t)-r*e.v;e.v+=o*i,e.x+=e.v*i,a-=i}let o=Math.abs(e.x-t)<8e-4&&Math.abs(e.v)<8e-4;return o&&(e.x=t,e.v=0),!o}function ae(e){let t=document.createElement(`style`);return t.setAttribute(`data-belief-deck-style`,e),t.textContent=`
.${e} {
  position: relative;
  width: 100%;
  max-width: 100%;
  background-color: #cfcec6;
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
  touch-action: pan-y;
  outline: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
}
.${e}:focus-visible {
  box-shadow: inset 0 0 0 2px #1e5aa8;
}
.${e}__grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image:
    linear-gradient(to right, rgba(40, 39, 35, 0.085) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(40, 39, 35, 0.085) 1px, transparent 1px);
  background-size: 38px 38px;
  transition: opacity 180ms ease;
}
.${e}__stage {
  position: absolute;
  inset: 0;
  perspective: 1800px;
  overflow: hidden;
}
.${e}__card {
  position: absolute;
  left: 50%;
  top: 50%;
  transform-style: preserve-3d;
  cursor: pointer;
  border: none;
  padding: 0;
  margin: 0;
  background: transparent;
  will-change: transform, filter, opacity;
  outline: none;
  text-align: left;
}
.${e}__card:focus-visible .${e}__card-inner {
  box-shadow: 0 0 0 3px #1e5aa8, 0 18px 40px rgba(24, 24, 20, 0.24);
}
.${e}__card-inner {
  position: relative;
  width: 100%;
  height: 100%;
  transform-style: preserve-3d;
  border-radius: 12px;
  box-shadow: 0 16px 38px rgba(28, 27, 22, 0.16), 0 2px 6px rgba(28, 27, 22, 0.08);
  transition: box-shadow 220ms ease;
}
.${e}__face {
  position: absolute;
  inset: 0;
  backface-visibility: hidden;
  -webkit-backface-visibility: hidden;
  overflow: clip;
  border-radius: inherit;
  box-sizing: border-box;
}
.${e}__back {
  background: #ffffff;
  padding: 14px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
}
.${e}__back-art {
  position: relative;
  flex: 1;
  min-height: 0;
  border-radius: 6px;
  overflow: hidden;
}
.${e}__back-art canvas {
  width: 100%;
  height: 100%;
  display: block;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
}
.${e}__back-meta {
  position: absolute;
  inset: auto 8px 8px 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  pointer-events: none;
}
.${e}__back-label {
  max-width: 70%;
  padding: 3px 8px;
  border-radius: 999px;
  background: rgba(250, 249, 246, 0.92);
  color: #1c1d21;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
}
.${e}__back-badge {
  padding: 3px 7px;
  border-radius: 999px;
  background: rgba(20, 22, 26, 0.82);
  color: #faf9f6;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.01em;
  white-space: nowrap;
}
.${e}__back-badge.is-done {
  background: rgba(22, 130, 82, 0.92);
}
.${e}__back-badge.is-skip {
  background: rgba(90, 92, 98, 0.82);
}
.${e}__front {
  transform: rotateY(180deg);
  background: #faf9f6;
  display: flex;
  flex-direction: column;
  cursor: default;
}
.${e}__front-top {
  position: relative;
  flex: 0 0 64%;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 0;
  background: #faf9f6;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: 24px 24px 12px;
  overflow: clip;
}
.${e}__front-top.has-slot {
  flex: 0 0 74%;
}
.${e}__front-eyebrow {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: rgba(28, 28, 24, 0.48);
  margin-bottom: 12px;
  padding-right: 36px;
  flex-shrink: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.${e}__front-question {
  font-family: Georgia, "Times New Roman", "Songti SC", "Noto Serif SC", serif;
  color: #161614;
  line-height: 1.04;
  letter-spacing: -0.045em;
  margin: 0;
  font-weight: 400;
  overflow-wrap: break-word;
}
.${e}__front-slot {
  flex: 1;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
  overflow-y: auto;
  overflow-x: clip;
  -webkit-overflow-scrolling: touch;
}
.${e}__front-bottom {
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
}
.${e}__front-bottom canvas {
  width: 100%;
  height: 100%;
  display: block;
  image-rendering: pixelated;
  image-rendering: crisp-edges;
}
.${e}__close {
  position: absolute;
  top: 14px;
  right: 14px;
  width: 30px;
  height: 30px;
  border-radius: 999px;
  border: 1px solid rgba(28, 28, 24, 0.14);
  background: rgba(250, 249, 246, 0.92);
  color: #1c1c18;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 6;
  padding: 0;
  transition: background 140ms ease, transform 140ms ease;
}
.${e}__close:hover {
  background: #eceae2;
}
.${e}__close:focus-visible {
  outline: 2px solid #1e5aa8;
  outline-offset: 2px;
}
.${e}__nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 36px;
  height: 36px;
  border-radius: 999px;
  border: 1px solid rgba(28, 28, 24, 0.14);
  background: rgba(250, 249, 246, 0.78);
  color: #1c1c18;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  z-index: 5;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  padding: 0;
  transition: opacity 180ms ease, background 140ms ease;
}
.${e}__nav:hover {
  background: rgba(250, 249, 246, 0.96);
}
.${e}__nav:focus-visible {
  outline: 2px solid #1e5aa8;
  outline-offset: 2px;
}
.${e}__nav--prev { left: 16px; }
.${e}__nav--next { right: 16px; }
.${e}__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
@media (max-width: 520px) {
  .${e}__brand { top: 14px; left: 14px; }
  .${e}__corner { top: 16px; right: 14px; font-size: 11px; }
  .${e}__nav { width: 32px; height: 32px; }
  .${e}__nav--prev { left: 8px; }
  .${e}__nav--next { right: 8px; }
}
`,t}function N(e,t,n,r){let i=e.data;for(let e=0;e<t*n;e++){let t=e*4;i[t]=r[0],i[t+1]=r[1],i[t+2]=r[2],i[t+3]=255}let a=(e,r,a)=>{let o=Math.round(e),s=Math.round(r);if(o<0||o>=t||s<0||s>=n)return;let c=(s*t+o)*4;i[c]=a[0],i[c+1]=a[1],i[c+2]=a[2],i[c+3]=255};return{px:a,symX:(e,n,r)=>{let i=Math.round(e),o=Math.round(n);a(i,o,r),a(t-1-i,o,r)},symXY:(e,r,i)=>{let o=Math.round(e),s=Math.round(r);a(o,s,i),a(t-1-o,s,i),a(o,n-1-s,i),a(t-1-o,n-1-s,i)},rect:(e,t,n,r,i)=>{for(let o=0;o<r;o++)for(let r=0;r<n;r++)a(e+r,t+o,i)},diamond:(e,t,n,r)=>{let i=Math.round(n);for(let n=-i;n<=i;n++){let o=i-Math.abs(n);for(let i=-o;i<=o;i++)a(e+i,t+n,r)}},ring:(e,t,n,r,i)=>{let o=Math.ceil(r);for(let s=-o;s<=o;s++)for(let c=-o;c<=o;c++){let o=Math.sqrt(c*c+s*s);o>=n&&o<=r&&a(e+c,t+s,i)}},disc:(e,t,n,r)=>{let i=Math.ceil(n);for(let o=-i;o<=i;o++)for(let s=-i;s<=i;s++)s*s+o*o<=n*n&&a(e+s,t+o,r)},plus:(e,t,n,r)=>{a(e,t,r);for(let i=1;i<=n;i++)a(e+i,t,r),a(e-i,t,r),a(e,t+i,r),a(e,t-i,r)}}}function P(e,t,n,r,i){for(let i=2;i<t-2;i++)(i%2==0||i<6||i>=t-6)&&(e.px(i,2,r),e.px(i,n-3,r));for(let i=2;i<n-2;i++)(i%2==0||i<6||i>=n-6)&&(e.px(2,i,r),e.px(t-3,i,r));e.symXY(4,4,i),e.symXY(5,4,i),e.symXY(4,5,i)}function oe(e,t,n,r){let i=n%m.length,a=m[i],o=j(a.bg),s=j(a.inks[0]),c=j(a.inks[1]||a.inks[0]),l=j(a.inks[2]||a.inks[1]||a.inks[0]),u=N(t,g,_,o),d=25.5,f=36.5,p=Math.floor(r*4),h=Math.round(Math.sin(r*2.2+i)*1.2);if(P(u,g,_,s,l),i===0){let e=23+Math.round((Math.sin(r*2.4)*.5+.5)*26);for(let e=0;e<6;e++)u.symXY(11+e,20,c),u.symXY(11,20+e,c);u.ring(d,f,9.2,12.2,s),u.disc(d,f,6.5,c),u.disc(d,f,3.3,l),u.px(23,34,o),u.px(24,34,o);for(let t=13;t<=38;t++)((t+p)%2==0||t%4==0)&&u.px(t,e,l);u.plus(10,12+p%2,p%3==0?2:1,s),u.plus(41,61-p%2,p%3==1?2:1,s)}else if(i===1){for(let e=0;e<5;e++){let t=27+e*5;u.symX(10,t,s),u.symX(11,t,s),u.symX(12,t,s);let n=16+e*5;u.rect(n,16,2,4,s),u.rect(n,54,2,4,s)}u.rect(14,21,24,32,l),u.rect(16,23,20,28,o),u.diamond(25.5,36.5,9+p%2,s),u.diamond(25.5,36.5,5,c),u.diamond(25.5,36.5,2,l);let e=p%4;u.symXY(10-e,13,c),u.plus(26,10,e===0?2:1,c),u.plus(26,63,e===2?2:1,c)}else if(i===2){let e=24+h;u.rect(25,e-9,2,6,l),u.disc(25.5,e-10,p%2==0?2.8:2,c),u.rect(13,e,26,22,l),u.rect(15,e+2,22,18,s),u.rect(18,e+7,16,8,l),p%12==0?(u.rect(20,e+11,4,1,c),u.rect(28,e+11,4,1,c)):(u.rect(20,e+9,4,4,c),u.rect(28,e+9,4,4,c),u.px(21,e+10,o),u.px(29,e+10,o)),u.rect(10,e+7,3,8,c),u.rect(39,e+7,3,8,c),u.rect(19,e+24,14,7,s),u.diamond(25.5,e+27.5,2,c),u.plus(10,58,p%2==0?2:1,c),u.plus(41,16,p%2==1?2:1,c)}else if(i===3){let e=26+h;for(let t=0;t<4;t++)u.symX(5+t,e+4+t,s),u.symX(6+t,e+3+t,c),u.symX(7+t,e+5+t,l);u.rect(12,e,28,20,l),u.rect(14,e+2,24,16,o);for(let t=0;t<12;t++)u.symX(14+t,e+2+Math.floor(t*.72),l),u.symX(14+t,e+3+Math.floor(t*.72),c);u.diamond(25.5,e+11,4+ +(p%2==0),s),u.diamond(25.5,e+11,2,c),u.plus(26,13,p%3==0?2:1,s),u.plus(26,60,p%3==1?2:1,c)}else if(i===4){u.rect(25,16,2,42,s);for(let e=0;e<10;e++)u.symX(24-e,32-e,s),u.symX(24-e,33-e,s),u.symX(24-e,46-e,s);let e=3.2+(p%2==0?.5:0);u.disc(25.5,16,e,c),u.disc(14.5,22,3,c),u.disc(36.5,22,3,c),u.disc(14.5,36,2.5,c),u.disc(36.5,36,2.5,c),u.disc(25.5,58,3.2,s),u.px(25,15,o),u.plus(10,50+p%2,1,c),u.plus(41,14-p%2,1,c)}else if(i===5){let e=24+h;u.rect(10,e,32,24,c),u.rect(12,e+2,13,20,o),u.rect(27,e+2,13,20,o),u.rect(25,e+1,2,25,s);for(let t=0;t<4;t++){let n=e+6+t*4,r=t===3?6:9;u.rect(14,n,r,2,s),u.rect(29,n,r,2,s)}u.symX(25,e+26,s),u.plus(26,13+p%2,p%2==0?2:1,s),u.plus(26,61-p%2,1,c)}else if(i===6){u.ring(d,f,13,15.2,l),u.ring(d,f,7.5,9.5,s),u.diamond(d,f,11,c),u.diamond(d,f,6,o),u.diamond(d,f,3+p%2,s);for(let e=0;e<18;e++)e%2==0&&(u.px(25.5,13+e,l),u.px(25.5,60-e,l));u.symXY(11,16+p%2,c),u.plus(26,11,1,s),u.plus(26,62,1,s)}else if(i===7){u.rect(14,16,24,3,s),u.rect(14,55,24,3,s);for(let e=0;e<18;e++){let t=Math.max(1,10-Math.floor(e*.52));if(u.symX(25-t,19+e,s),u.symX(25-t,54-e,s),e>6+p%5)for(let n=-t+2;n<=t-2;n++)u.px(25.5+n,19+e,c);if(e<6+p%5)for(let n=-t+2;n<=t-2;n++)u.px(25.5+n,54-e,c)}for(let e=0;e<3;e++){let t=36+(e*4+p*2)%12;u.px(25,t,c),u.px(26,t,c)}}else{let e=10+p%2;u.disc(d,f,e,s),u.disc(d,f,5,o),u.diamond(d,f,3,s);for(let e=0;e<8;e++){let t=e*Math.PI/4+r*.35;for(let e=14;e<=20;e+=2)u.px(d+Math.cos(t)*e,f+Math.sin(t)*e,s)}u.plus(10,14,p%2==0?2:1,s),u.plus(41,14,p%2==1?2:1,s),u.plus(10,59,p%2==1?2:1,s),u.plus(41,59,p%2==0?2:1,s)}e.putImageData(t,0,0)}function se(e,t,n,r,i){let a=r%m.length,o=m[a],s=j(o.bg),c=j(o.inks[0]),l=j(o.inks[1]||o.inks[0]),u=j(o.inks[2]||o.inks[1]||o.inks[0]),d=N(t,v,y,s),f=Math.floor(i*4),p=25.5;for(let e=0;e<v;e++)(e+Math.floor(i*2))%4!=0&&d.px(e,25,c);if(a===0){d.ring(p,13,6.2,8.6,c),d.disc(p,13,4.4,l),d.disc(p,13,2,u),d.px(24,11,s);let e=4+Math.round((Math.sin(i*2.5)*.5+.5)*18);for(let t=6;t<=45;t++)(t+f)%2==0&&d.px(t,e,u);d.symX(10,6+f%2,c),d.plus(9,17,1,c),d.plus(42,17,1,c)}else if(a===1){d.rect(0,14,v,1,c),d.rect(6,10,14,1,c),d.rect(32,10,14,1,c),d.diamond(p,14,6.5+ +(f%2==0),u),d.diamond(p,14,4.2,c),d.diamond(p,14,2,l);let e=f*3%22;d.symX(e,14,l),d.plus(9,6+f%2,1,l),d.plus(42,6+(f+1)%2,1,l)}else if(a===2){let e=9+Math.round(Math.sin(i*2.6)*.8);d.rect(25,e-5,2,5,u),d.disc(p,e-6,f%2==0?2.4:1.8,l),d.rect(14,e,24,17,u),d.rect(16,e+2,20,15,c),d.rect(18,e+6,16,7,u),f%10==0?(d.rect(20,e+9,4,1,l),d.rect(28,e+9,4,1,l)):(d.rect(20,e+7,4,4,l),d.rect(28,e+7,4,4,l),d.px(21,e+8,s),d.px(29,e+8,s)),d.rect(11,e+6,3,7,l),d.rect(38,e+6,3,7,l),d.plus(7,7+f%2,1,l),d.plus(44,10-f%2,1,l)}else if(a===3){let e=t.data,n=i*1.3;for(let t=0;t<y;t++){let r=t/25;for(let i=0;i<v;i++){let a=Math.abs(i-p)/(v/2),o=(M(Math.min(i,51-i),t,409)-.5)*.08,d=(a-.36)/.24,f=(r-.42+.04*Math.sin(n+a*2.2))/.34,m=Math.sqrt(d*d+f*f)+o,h=Math.sin(n*1.8+r*4.5)*.05,g=(.12+r*.56)*(.9+.14*Math.sin(n*1.1-r*3.1))-a+(r-.18)*.25+h+o,_=s;m<.88?_=u:m<1.12&&(_=l),r>.22&&g>.16?_=c:r>.34&&g>.07&&_===s&&(_=l);let y=(t*v+i)*4;e[y]=_[0],e[y+1]=_[1],e[y+2]=_[2],e[y+3]=255}}}else if(a===4){for(let e=0;e<v;e++){let t=15+Math.round(Math.sin(e*.18)*4+Math.cos(e*.09)*2);for(let n=t;n<y;n++)d.px(e,n,n===t?l:c)}[[10,6],[19,4],[26,7],[34,5],[42,8]].forEach(([e,t],n)=>{d.plus(e,t,(f+n)%3==0?2:1,l)})}else if(a===5){d.rect(8,10,36,15,l),d.rect(10,12,15,11,s),d.rect(27,12,15,11,s),d.rect(25,11,2,14,c);for(let e=0;e<3;e++)d.rect(12,14+e*3,10,1,c),d.rect(30,14+e*3,10,1,c);d.plus(13,5+f%2,1,c),d.plus(38,6-f%2,1,c),d.plus(26,4+f%2,1,l)}else if(a===6){for(let e=4;e<y;e+=6)for(let t=0;t<v;t+=6)d.px(t,e,u);for(let e=0;e<v;e++){let t=14+Math.round(Math.sin(e*.24+i*2.2)*5),n=15+Math.round(Math.cos(e*.16-i*1.6)*4);d.px(e,t,c),d.px(e,t+1,c),d.px(e,n,l)}}else if(a===7){for(let e=0;e<v;e++){let t=14+Math.round(Math.sin(e*.3+i*2.6)*2.5);for(let n=t;n<y;n++)d.px(e,n,(n+e)%5==0?l:c);(e+f)%8==0&&d.px(e,t-1,l)}d.plus(14,6+f%2,1,l),d.plus(37,7-f%2,1,c)}else{d.disc(p,25,11+ +(f%2==0),c),d.disc(p,25,6,s),d.disc(p,25,3,c);for(let e=0;e<7;e++){let t=-Math.PI+(e+.5)*(Math.PI/7)+Math.sin(i*1.2)*.08;for(let e=14;e<=20;e+=2)d.px(p+Math.cos(t)*e,25+Math.sin(t)*e,c)}}e.putImageData(t,0,0)}var F=0;function ce(e,t={}){F+=1;let n=`bcd-${F}`,r=ae(n);e.appendChild(r);let i=document.createElement(`div`);i.className=n,i.tabIndex=0,i.setAttribute(`role`,`region`),i.setAttribute(`aria-label`,`Card deck`);let a=document.createElement(`div`);a.className=`${n}__grid`,i.appendChild(a);let o=document.createElement(`div`);o.className=`${n}__stage`,i.appendChild(o);let s=document.createElement(`button`);s.type=`button`,s.className=`${n}__nav ${n}__nav--prev`,s.setAttribute(`aria-label`,`Previous card`),s.innerHTML=`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>`,i.appendChild(s);let c=document.createElement(`button`);c.type=`button`,c.className=`${n}__nav ${n}__nav--next`,c.setAttribute(`aria-label`,`Next card`),c.innerHTML=`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>`,i.appendChild(c);let l=document.createElement(`div`);l.className=`${n}__sr`,l.setAttribute(`aria-live`,`polite`),l.setAttribute(`aria-atomic`,`true`),i.appendChild(l),e.appendChild(i);let u={height:675,locale:`en`,eyebrow:`Foundational Questions`,cornerLabel:`leibox.design`,paused:!1,...t},d=typeof u.index==`number`?A(Math.round(u.index),h):0,m=typeof u.active==`number`?A(Math.round(u.active),h):null,ne=null,j=!1,M={x:d,v:0},N=Array.from({length:h},(e,t)=>({x:+(m===t),v:0})),P=typeof u.time==`number`?u.time:0,ce=k,I=1200,le=675,L=()=>Array.isArray(u.questions)&&u.questions.length>0?u.questions:u.locale===`zh`?p:f,ue=()=>{let e=u.height;typeof e==`number`?i.style.height=`${e}px`:typeof e==`string`&&e.trim()?i.style.height=e:i.style.height=`675px`},R=[];for(let e=0;e<h;e++){let t=document.createElement(`div`);t.className=`${n}__card`,t.setAttribute(`role`,`button`),t.setAttribute(`tabindex`,e===d?`0`:`-1`),t.dataset.cardIndex=String(e);let r=document.createElement(`div`);r.className=`${n}__card-inner`;let i=document.createElement(`div`);i.className=`${n}__face ${n}__back`;let a=document.createElement(`div`);a.className=`${n}__back-art`;let s=document.createElement(`canvas`);s.width=g,s.height=_;let c=s.getContext(`2d`),l=c.createImageData(g,_);a.appendChild(s);let f=document.createElement(`div`);f.className=`${n}__back-meta`;let p=document.createElement(`span`);p.className=`${n}__back-label`;let m=document.createElement(`span`);m.className=`${n}__back-badge`,f.appendChild(p),f.appendChild(m),a.appendChild(f),i.appendChild(a);let h=document.createElement(`div`);h.className=`${n}__face ${n}__front`;let b=document.createElement(`div`);b.className=`${n}__front-top`;let x=document.createElement(`button`);x.type=`button`,x.className=`${n}__close`,x.setAttribute(`aria-label`,u.locale===`zh`?`关闭卡片`:`Close card`),x.innerHTML=`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>`;let ee=document.createElement(`div`);ee.className=`${n}__front-eyebrow`;let S=document.createElement(`p`);S.className=`${n}__front-question`;let C=document.createElement(`div`);C.className=`${n}__front-slot`,C.style.display=`none`,b.appendChild(x),b.appendChild(ee),b.appendChild(S),b.appendChild(C);let w=document.createElement(`div`);w.className=`${n}__front-bottom`;let T=document.createElement(`canvas`);T.width=v,T.height=y;let E=T.getContext(`2d`),D=E.createImageData(v,y);w.appendChild(T),h.appendChild(b),h.appendChild(w),r.appendChild(i),r.appendChild(h),t.appendChild(r),o.appendChild(t);let O={index:e,el:t,inner:r,back:i,backCanvas:s,backCtx:c,backImg:l,backMeta:f,backLabel:p,backBadge:m,front:h,frontTop:b,closeBtn:x,eyebrow:ee,qEl:S,slotEl:C,frontCanvas:T,frontCtx:E,frontImg:D};R.push(O),x.addEventListener(`click`,e=>{e.stopPropagation(),J(null,!0)}),u.onFaceSlotMount&&u.onFaceSlotMount(e,C)}let de=()=>{let e=L(),t=!!u.onFaceSlotMount;for(let r=0;r<h;r++){let i=R[r],a=e[r]??e[r%e.length]??``,o=u.cardTitles?.[r],s=u.cardBadges?.[r];i.eyebrow.textContent=u.eyebrow??(u.locale===`zh`?`核心提问`:`Foundational Questions`),i.qEl.textContent=a,i.qEl.style.display=t?`none`:``,i.slotEl.style.display=t?``:`none`,i.frontTop.classList.toggle(`has-slot`,t),i.closeBtn.setAttribute(`aria-label`,u.locale===`zh`?`关闭卡片`:`Close card`),i.el.setAttribute(`aria-label`,o||a),i.backLabel.textContent=o||``,i.backLabel.style.display=o?``:`none`,i.backBadge.textContent=s||``,i.backBadge.style.display=s?``:`none`,i.backBadge.className=`${n}__back-badge`,s&&/已|完成|就绪|连接|授权/.test(s)?i.backBadge.classList.add(`is-done`):s&&/跳过/.test(s)&&i.backBadge.classList.add(`is-skip`),i.backMeta.style.display=o||s?`flex`:`none`,i.el.setAttribute(`tabindex`,r===d?`0`:`-1`)}},et=e=>{let t=m!==null&&N[m]?.x>.92;for(let n=0;n<h;n++){let r=R[n];t?n===m&&se(r.frontCtx,r.frontImg,r.backImg,n,e):(oe(r.backCtx,r.backImg,n,e),N[n].x>.25&&se(r.frontCtx,r.frontImg,r.backImg,n,e))}},tt=()=>{let e=Math.max(I/b,.46),t=le*.64,n=S*e,r=C*e;if(r>t){let e=t/r;n*=e,r*=e}let i=Math.max(I/b,.56),a=Math.min(I-48,w*i),o=T/w*a,s=Math.max(320,le-48);o>s&&(o=s,a=w/T*o);let c=n/S*x;return{closedW:n,closedH:r,openW:a,openH:o,radiusPx:c}},z=()=>{let{closedW:e,closedH:t,openW:n,openH:r,radiusPx:i}=tt(),o=N.reduce((e,t)=>Math.max(e,t.x),0),l=18*Math.min(1,I/b+.35);a.style.opacity=String(Math.max(0,1-o*1.15));let u=Math.max(0,1-o*1.5);s.style.opacity=String(u),c.style.opacity=String(u),s.style.pointerEvents=o>.2?`none`:`auto`,c.style.pointerEvents=o>.2?`none`:`auto`;for(let a=0;a<h;a++){let s=R[a],c=re(a-M.x,h),u=c*ee,d=u*Math.PI/180,f=Math.sin(d)*i,p=(1-Math.cos(d))*i,g=Math.max(0,Math.min(1,N[a].x)),_=e+(n-e)*g,v=t+(r-t)*g,y=f*(1-g),b=p*(1-g),x=u*(1-g),C=180*g,w=12+8*g,T=(o>0&&g<o?Math.min(1,Math.max(0,o-g)):0)*l,E=g>.02?200+Math.round(g*100):Math.round(100-Math.abs(c)*10);s.el.style.width=`${_.toFixed(1)}px`,s.el.style.height=`${v.toFixed(1)}px`,s.el.style.zIndex=String(E),s.el.style.transform=`translate(-50%, -50%) translate3d(${y.toFixed(2)}px, ${b.toFixed(2)}px, 0) rotate(${x.toFixed(2)}deg)`,s.el.style.filter=T>.1?`blur(${T.toFixed(2)}px)`:``,s.el.style.opacity=Math.abs(c)>4.6&&g<.01?`0`:`1`,s.el.style.pointerEvents=o>.35&&g<.2?`none`:`auto`,s.el.setAttribute(`aria-expanded`,a===m?`true`:`false`),s.inner.style.transform=`rotateY(${C.toFixed(2)}deg)`,s.inner.style.borderRadius=`${w.toFixed(1)}px`,s.back.style.padding=`${(_/S*14).toFixed(1)}px`,s.frontTop.style.padding=`22px 24px 12px`,s.frontTop.scrollLeft!==0&&(s.frontTop.scrollLeft=0),s.slotEl.scrollLeft!==0&&(s.slotEl.scrollLeft=0),s.qEl.style.fontSize=`${Math.max(16,_*.093).toFixed(1)}px`,s.closeBtn.style.visibility=g>.5?`visible`:`hidden`,s.closeBtn.tabIndex=a===m?0:-1}},B=()=>typeof u.reducedMotion==`boolean`?u.reducedMotion:typeof window<`u`&&window.matchMedia?.(`(prefers-reduced-motion: reduce)`).matches,V=0,H=0,U=!0,W=typeof document<`u`?!document.hidden:!0,nt=!1,G=()=>!j&&!u.paused&&U&&W,rt=()=>B()?!1:typeof u.time!=`number`||Math.abs(M.x-d)>.001||Math.abs(M.v)>.001||N.some((e,t)=>{let n=+(m===t);return Math.abs(e.x-n)>.001||Math.abs(e.v)>.001}),it=()=>{V&&=(cancelAnimationFrame(V),0),H=0},at=e=>{if(V=0,!G())return;H===0&&(H=e);let t=Math.min(Math.max(0,(e-H)/1e3),.05);H=e;let n=B(),r=!1;if(!nt){if(n)(M.x!==d||M.v!==0)&&(M.x=d,M.v=0,r=!0);else{let e=M.x,n=re(d-M.x,h);(ie(M,M.x+n,E,D,t)||M.x!==e)&&(r=!0)}}for(let e=0;e<h;e++){let i=+(m===e);if(n)(N[e].x!==i||N[e].v!==0)&&(N[e].x=i,N[e].v=0,r=!0);else{let n=N[e].x;(ie(N[e],i,O,te,t)||N[e].x!==n)&&(r=!0)}}r&&z(),!n&&typeof u.time!=`number`&&(P+=t,(ce+=t)>=k&&(ce%=k,et(P))),G()&&rt()&&(V=requestAnimationFrame(at))},K=()=>{if(!j){if(B()){M.x=d,M.v=0;for(let e=0;e<h;e++)N[e].x=+(m===e),N[e].v=0;z()}else G()&&!V&&(H=0,V=requestAnimationFrame(at))}},q=(e,t,n=!1)=>{let r=A(e,h),i=r!==d;d=r;for(let e=0;e<h;e++)R[e].el.setAttribute(`tabindex`,e===d?`0`:`-1`);n||B()?(M.x=d,M.v=0,z()):K(),t&&i&&u.onIndexChange?.(d)},J=(e,t,n=!1)=>{let r=typeof e==`number`?A(e,h):null,i=m;if(m=r,r!==null){ne=R[r].el,r!==d&&q(r,t,n);let e=L()[r]??``,i=u.cardTitles?.[r];l.textContent=i?`${i}: ${e}`:e}else if(i!==null&&t&&(l.textContent=u.locale===`zh`?`已收起卡片`:`Card closed`,ne)){let e=ne;requestAnimationFrame(()=>{j||e.focus({preventScroll:!0})})}if(n||B()){for(let e=0;e<h;e++)N[e].x=+(m===e),N[e].v=0;z()}else K();t&&r!==i&&u.onActiveChange?.(m),r!==null&&t&&requestAnimationFrame(()=>{!j&&m===r&&R[r].closeBtn.focus({preventScroll:!0})})},ot=0,st=0,Y=!1,ct=null,lt=null,X=e=>{if(m!==null||e.button!==0&&e.pointerType===`mouse`)return;let t=e.target.closest?.(`.${n}__card`);e.target.closest?.(`.${n}__nav`)||(nt=!0,Y=!1,ct=e.pointerId,ot=e.clientX,st=M.x,lt=t?Number(t.dataset.cardIndex):null,i.setPointerCapture?.(e.pointerId))},Z=e=>{if(!nt||e.pointerId!==ct)return;let t=e.clientX-ot;if(Math.abs(t)>6&&(Y=!0),Y){let e=Math.max(120,I*.16),n=st-t/e;M.v=(n-M.x)*32,M.x=n,z()}},ut=e=>{if(!(!nt||ct!==null&&e.pointerId!==ct)){nt=!1;try{i.releasePointerCapture?.(e.pointerId)}catch{}if(ct=null,!Y&&lt!==null)J(lt,!0);else if(Y){let e=Math.round(M.x);q(e,!0),K()}lt=null}},dt=e=>{if(m===null)return;let t=e.target.closest?.(`.${n}__card`);t?Number(t.dataset.cardIndex)===m&&(e.target.closest?.(`.${n}__front-slot`)||e.target.closest?.(`.${n}__close`)||J(null,!0)):J(null,!0)},en=!1,tn=e=>{if(m!==null)return;let t=Math.abs(e.deltaX)>Math.abs(e.deltaY)&&Math.abs(e.deltaX)>4,n=e.shiftKey&&Math.abs(e.deltaY)>4;if(!t&&!n||(e.preventDefault(),en))return;en=!0;let r=t?e.deltaX:e.deltaY;q(d+(r>0?1:-1),!0),setTimeout(()=>{en=!1},240)},nn=e=>{e.key===`Escape`&&m!==null?(e.preventDefault(),e.stopPropagation(),J(null,!0)):e.target.closest?.(`.${n}__front-slot`)||m===null&&(e.key===`ArrowRight`?(e.preventDefault(),q(d+1,!0)):e.key===`ArrowLeft`?(e.preventDefault(),q(d-1,!0)):e.key===`Home`?(e.preventDefault(),q(0,!0)):e.key===`End`?(e.preventDefault(),q(8,!0)):(e.key===`Enter`||e.key===` `)&&(e.preventDefault(),J(d,!0)))},Q=e=>{e.stopPropagation(),q(d-1,!0)},rn=e=>{e.stopPropagation(),q(d+1,!0)};i.addEventListener(`pointerdown`,X),i.addEventListener(`pointermove`,Z),i.addEventListener(`pointerup`,ut),i.addEventListener(`pointercancel`,ut),o.addEventListener(`click`,dt),i.addEventListener(`wheel`,tn,{passive:!1}),i.addEventListener(`keydown`,nn),s.addEventListener(`click`,Q),c.addEventListener(`click`,rn);let an=()=>{let t=i.getBoundingClientRect();I=Math.max(280,t.width||e.clientWidth||1200),le=Math.max(300,t.height||675),z()},on=typeof ResizeObserver<`u`?new ResizeObserver(an):null;on?.observe(i);let $=typeof IntersectionObserver<`u`?new IntersectionObserver(e=>{U=e[0]?.isIntersecting??!0,G()?K():it()},{threshold:0}):null;$?.observe(i);let sn=()=>{W=!document.hidden,G()?K():it()};return document.addEventListener(`visibilitychange`,sn),ue(),de(),an(),et(P),K(),{update(e={}){let t=u.time,n=u.index,r=u.active;u={...u,...e},ue(),de(),typeof e.index==`number`&&e.index!==n&&q(e.index,!1),`active`in e&&e.active!==r&&J(e.active??null,!1),typeof e.time==`number`&&e.time!==t&&(P=e.time,et(P)),u.paused?it():K(),an()},setIndex(e,t=!1){q(e,!1,t)},setActive(e,t=!1){J(e,!1,t)},next(){q(d+1,!0)},prev(){q(d-1,!0)},destroy(){if(!j){if(j=!0,it(),on?.disconnect(),$?.disconnect(),document.removeEventListener(`visibilitychange`,sn),i.removeEventListener(`pointerdown`,X),i.removeEventListener(`pointermove`,Z),i.removeEventListener(`pointerup`,ut),i.removeEventListener(`pointercancel`,ut),o.removeEventListener(`click`,dt),i.removeEventListener(`wheel`,tn),i.removeEventListener(`keydown`,nn),s.removeEventListener(`click`,Q),c.removeEventListener(`click`,rn),u.onFaceSlotMount)for(let e=0;e<h;e++)u.onFaceSlotMount(e,null);i.remove(),r.remove()}}}}var I=r();function le({className:e,renderCardContent:t,...n}){let r=u.useRef(null),i=u.useRef(null),[a,o]=u.useState(()=>Array.from({length:9},()=>null)),s=u.useRef(n);s.current=n;let c=!!t;u.useEffect(()=>{let e=r.current;if(!e)return;let t=ce(e,{...s.current,onFaceSlotMount:c?(e,t)=>{o(n=>{if(n[e]===t)return n;let r=n.slice();return r[e]=t,r})}:void 0});return i.current=t,()=>{t.destroy(),i.current=null}},[c]),u.useEffect(()=>{i.current?.update(n)},[n.height,n.reducedMotion,n.index,n.active,n.questions,n.locale,n.eyebrow,n.cornerLabel,n.paused,n.time,n.cardBadges,n.cardTitles,n.onActiveChange,n.onIndexChange]);let l=()=>i.current?.setActive(null),f=e=>{i.current?.setIndex(e),i.current?.setActive(e)};return I.jsx(`div`,{ref:r,className:e,style:{width:`100%`},children:t?a.map((e,n)=>e?d.createPortal(t(n,{close:l,goTo:f}),e,`bcd-slot-${n}`):null):null})}var L=`127.0.0.1`,ue=`http://${L}:3425/v1`,R=`https://aistudio.baidu.com/account/accessToken`,de=`https://github.com/settings/tokens/new?scopes=read:user,public_repo&description=ReadX`,et=[{id:`magpie`,name:`Magpie 网关`,kind:`magpie`,baseURL:ue,model:`workbuddy/deepseek-v4.1-flash`,local:!0},{id:`deepseek`,name:`DeepSeek`,kind:`openai`,baseURL:`https://api.deepseek.com/v1`,model:`deepseek-chat`},{id:`kimi`,name:`Kimi`,kind:`openai`,baseURL:`https://api.moonshot.cn/v1`,model:`moonshot-v1-8k`},{id:`qwen`,name:`通义千问`,kind:`openai`,baseURL:`https://dashscope.aliyuncs.com/compatible-mode/v1`,model:`qwen-plus`},{id:`glm`,name:`智谱 GLM`,kind:`openai`,baseURL:`https://open.bigmodel.cn/api/paas/v4`,model:`glm-4-plus`},{id:`siliconflow`,name:`硅基流动`,kind:`openai`,baseURL:`https://api.siliconflow.cn/v1`},{id:`volcengine`,name:`火山方舟`,kind:`openai`,baseURL:`https://ark.cn-beijing.volces.com/api/v3`},{id:`qianfan`,name:`百度千帆`,kind:`openai`,baseURL:`https://qianfan.baidubce.com/v2`,model:`deepseek-r1`},{id:`tokenhub`,name:`腾讯 TokenHub`,kind:`openai`,baseURL:`https://tokenhub.tencentmaas.com/v1`,model:`hy3`},{id:`hunyuan`,name:`腾讯混元`,kind:`openai`,baseURL:`https://api.hunyuan.cloud.tencent.com/v1`,model:`hunyuan-turbos-latest`},{id:`openai`,name:`OpenAI`,kind:`openai`,baseURL:`https://api.openai.com/v1`,model:`gpt-4o-mini`},{id:`gemini`,name:`Google Gemini`,kind:`openai`,baseURL:`https://generativelanguage.googleapis.com/v1beta/openai`,model:`gemini-3.8-flash`},{id:`xai`,name:`xAI / Grok`,kind:`openai`,baseURL:`https://api.x.ai/v1`,model:`grok-4.7`},{id:`groq`,name:`Groq`,kind:`openai`,baseURL:`https://api.groq.com/openai/v1`,model:`llama-3.1-8b-instant`},{id:`mistral`,name:`Mistral AI`,kind:`openai`,baseURL:`https://api.mistral.ai/v1`,model:`mistral-small-latest`},{id:`deepinfra`,name:`DeepInfra`,kind:`openai`,baseURL:`https://api.deepinfra.com/v1/openai`,model:`deepseek-ai/DeepSeek-V4.1-Flash`},{id:`anthropic`,name:`Anthropic`,kind:`anthropic`,baseURL:`https://api.anthropic.com/v1`,model:`claude-sonnet-4-5`},{id:`openrouter`,name:`OpenRouter`,kind:`openai`,baseURL:`https://openrouter.ai/api/v1`},{id:`ollama`,name:`本机 Ollama`,kind:`openai`,baseURL:`http://${L}:11434/v1`,model:`qwen2.5:7b`,local:!0},{id:`lmstudio`,name:`LM Studio`,kind:`openai`,baseURL:`http://${L}:1234/v1`,local:!0},{id:`codex`,name:`Codex CLI`,kind:`codex`,logo:`openai`},{id:`workbuddy`,name:`WorkBuddy`,kind:`workbuddy`,logo:`workbuddy`},{id:`claude-cli`,name:`Claude CLI`,kind:`claude`,logo:`claude`},{id:`kimi-cli`,name:`Kimi CLI`,kind:`kimi`,logo:`kimi`},{id:`custom`,name:`自定义`,kind:`openai`,custom:!0}],tt=[`1 · OCR 配置`,`2 · AI 服务配置`,`3 · Bot 配置`,`4 · 个人邮箱`,`5 · 授权 GitHub`,`文献精读与翻译`,`LaTeX Studio`,`研究工作台`,`准备就绪`],z=[`配置百度 PaddleOCR 令牌，开启 PDF 版面识别与高精度公式抽取。`,`优先自动探测本机 Magpie 网关；若未运行，可任选下方 AI 服务商接入。`,`默认全部智能体跟随全局 AI 模型，进入 ReadX Lab 后可逐个单独配置。`,`接入个人邮箱以同步审稿邀请与学术邮件（可随时跳过）。`,`授权 GitHub Personal Access Token 以解锁瀑布流与仓库探索（可随时跳过）。`,`双栏原文对照、公式保护翻译与五重奏深度精读，一键沉淀研究笔记。`,`实时预览 lualatex / xelatex / pdflatex，内置 AI 编译排错助教。`,`待办、番茄钟、顶会截稿倒计时与研究灵感画布，和灵枢实时双向同步。`,`环境检测已完成，点击下方按钮通过液态玻璃转场进入 ReadX。`];function B({onComplete:e}){let[t,n]=u.useState(0),[r,f]=u.useState(0),[p,m]=u.useState(()=>typeof window<`u`?window.innerHeight:760),h=u.useRef(!1),g=u.useRef(null),[_,v]=u.useState(`idle`),y=_!==`idle`,[b,x]=u.useState(`checking`),[ee,S]=u.useState(``),[C,w]=u.useState(!1),[T,E]=u.useState(``),[D,O]=u.useState(`checking`),[te,ne]=u.useState(null),[k,A]=u.useState(`deepseek`),[re,j]=u.useState(`https://api.deepseek.com/v1`),[M,ie]=u.useState(`deepseek-chat`),[ae,N]=u.useState(``),[P,oe]=u.useState(!1),[se,F]=u.useState(``),[ce,L]=u.useState(``),[B,V]=u.useState(`done`),[H,U]=u.useState(`checking`),[W,nt]=u.useState(``),[G,rt]=u.useState(``),[it,at]=u.useState(``),[K,q]=u.useState(``),[J,ot]=u.useState(!1),[st,Y]=u.useState(``),[ct,lt]=u.useState(``),[X,Z]=u.useState(`checking`),[ut,dt]=u.useState(``),[en,tn]=u.useState(!1),[nn,Q]=u.useState(``),[rn,an]=u.useState(``);u.useEffect(()=>{let e=()=>m(window.innerHeight);return window.addEventListener(`resize`,e),()=>window.removeEventListener(`resize`,e)},[]),u.useEffect(()=>{let e,t=!0,n=window.setTimeout(()=>{l().then(({warmSweep:n})=>{t&&(e=n(g.current??void 0,`center`))}).catch(()=>{})},1200);return()=>{t=!1,window.clearTimeout(n),e?.()}},[]);let on=u.useCallback(async e=>{x(`checking`),a.ocrSettings(e).then(t=>{if(e?.aborted)return;let n=!!(t?.configured||t?.providers?.paddle?.configured);x(n?`done`:`pending`),E(n?`已检测到 PaddleOCR 令牌配置`:`尚未配置 PaddleOCR 令牌`)}).catch(()=>{e?.aborted||(x(`pending`),E(`无法读取 OCR 配置，请粘贴令牌后重试`))}),O(`checking`),a.settings().then(async t=>{if(e?.aborted)return;let n=t?.magpie,r=n?.baseURL||ue;if(ne({available:!!n?.available,version:n?.version,modelCount:n?.modelCount,baseURL:r,error:n?.error}),n?.available)try{let i=await a.listModels({provider:`magpie`,baseURL:r}),o=t.provider===`magpie`&&t.model?t.model:i.models?.[0]||`workbuddy/deepseek-v4.1-flash`;if(await a.saveSettings({provider:`magpie`,baseURL:r,model:o}),e?.aborted)return;O(`done`),A(`magpie`),j(r),ie(o),L(`Magpie 网关 · ${o}`),F(`已自动检测到本机 Magpie${n.version?` v${n.version}`:``}（${n.modelCount||i.models?.length||0} 个模型）并完成配置`),V(`done`);return}catch{}t?.status?.configured?(O(`done`),L(`${t.provider} · ${t.model||`默认模型`}`),F(`已配置 ${t.provider}（${t.model||`默认`}）`),A(t.provider||`deepseek`),t.baseURL&&j(t.baseURL),t.model&&ie(t.model)):(O(`pending`),F(`未检测到本机 Magpie，请选择下方任意服务商完成配置`))}).catch(()=>{e?.aborted||(O(`pending`),F(`未检测到本机 Magpie，请选择下方服务商配置`))}),U(`checking`),o.listAccounts(e).then(t=>{if(e?.aborted)return;let n=t?.accounts?.[0];n?(U(`done`),lt(n.email),Y(`已接入 ${n.email}`)):(U(`pending`),Y(`可选：接入学术/个人邮箱，或点击跳过`))}).catch(()=>{e?.aborted||U(`pending`)}),Z(`checking`),i(`/v1/github/auth`,{signal:e}).then(t=>{e?.aborted||(t?.authorized?(Z(`done`),an(t.user?.login||`已授权`),Q(`已授权 @${t.user?.login||`GitHub`}`)):(Z(`pending`),Q(`可选：授权 GitHub Token，或点击跳过`)))}).catch(()=>{e?.aborted||Z(`pending`)})},[]);u.useEffect(()=>{let e=new AbortController;return on(e.signal),()=>e.abort()},[on]);let $=e=>e===`checking`?`检测中`:e===`done`?`已就绪`:e===`skipped`?`已跳过`:e===`error`?`待修正`:`待配置`,sn=u.useMemo(()=>[$(b),$(D),$(B),$(H),$(X),`功能`,`功能`,`功能`,`进入`],[b,D,B,H,X]),cn=async(e,t)=>{try{let n=await navigator.clipboard.readText();n.trim()?(e(n.trim()),t(`已从剪贴板粘贴`)):t(`剪贴板为空`)}catch{t(`无法读取剪贴板，请使用 Cmd/Ctrl+V 粘贴`)}},ln=async e=>{let t=ee.trim();if(!t)x(`error`),E(`请先粘贴百度 PaddleOCR 访问令牌`);else{w(!0),E(`正在保存并检测令牌…`);try{let n=await a.saveOCRSettings({provider:`paddle`,token:t,baseURL:`https://paddleocr.aistudio-app.com`});n?.configured||n?.providers?.paddle?.configured?(x(`done`),E(`PaddleOCR 令牌已保存并通过配置检测`),window.setTimeout(()=>e(1),500)):(x(`error`),E(`令牌已提交，但未检测到有效状态，请核对后重试`))}catch(e){x(`error`),E(e instanceof Error?e.message:`OCR 配置检测失败`)}finally{w(!1)}}},un=e=>{A(e.id),e.baseURL&&j(e.baseURL),e.model&&ie(e.model),e.custom&&(j(``),ie(``)),F(`已选择 ${e.name}`)},dn=async e=>{let t=et.find(e=>e.id===k);if(t){if(!t.local&&t.kind!==`codex`&&t.kind!==`claude`&&t.kind!==`kimi`&&t.kind!==`workbuddy`&&!ae.trim())O(`error`),F(`请填写 ${t.name} 的 API Key`);else{oe(!0),F(`正在保存并测试连接…`);try{let n=await a.saveSettings({provider:t.kind,baseURL:re.trim()||t.baseURL||``,model:M.trim()||t.model||``,apiKey:ae.trim()||void 0});if(n.status?.configured){O(`done`),L(`${t.name} · ${n.model||M||`默认`}`);try{let e=await a.testAI();F(e.ok?`连接成功（${e.latencyMs?`${e.latencyMs}ms`:`正常`}），可点击下一张`:`已保存配置，测试未返回预期响应`)}catch(e){F(`已保存配置（测试提示：${e instanceof Error?e.message:`请进入后确认`}）`)}window.setTimeout(()=>e(2),600)}else O(`error`),F(`保存成功但服务商状态仍未就绪，请检查地址与密钥`)}catch(e){O(`error`),F(e instanceof Error?e.message:`保存 AI 配置失败`)}finally{oe(!1)}}}},er=async e=>{if(nt(e),e.includes(`@`))try{let t=await o.getPresets(e);t?.inferred&&(it||at(t.inferred.imapHost||``),K||q(t.inferred.smtpHost||``))}catch{}},tr=async e=>{if(!W.trim()||!G.trim())U(`error`),Y(`请填写邮箱地址与授权码/密码，或直接跳过`);else{ot(!0),Y(`正在测试并接入邮箱…`);try{let t=it.trim(),n=K.trim(),r=993,i=465,a=`custom`;if(!t||!n){let e=await o.getPresets(W.trim());e?.inferred&&(t||=e.inferred.imapHost,n||=e.inferred.smtpHost,r=e.inferred.imapPort||993,i=e.inferred.smtpPort||465,a=e.inferred.provider||`custom`)}if(!t||!n){U(`error`),Y(`未能自动识别 IMAP/SMTP 主机，请展开填写或点击跳过`),ot(!1);return}let s=await o.testAccount({email:W.trim(),username:W.trim(),secret:G.trim(),authMode:`password`,imapHost:t,imapPort:r,imapSecurity:`tls`,smtpHost:n,smtpPort:i,smtpSecurity:`tls`});if(!s.ok){U(`error`),Y(`连接未通过：${s.imapMessage||s.smtpMessage}`),ot(!1);return}await o.createAccount({provider:a,displayName:W.trim().split(`@`)[0]||W.trim(),email:W.trim(),username:W.trim(),authMode:`password`,secret:G.trim(),imapHost:t,imapPort:r,imapSecurity:`tls`,smtpHost:n,smtpPort:i,smtpSecurity:`tls`,signature:``,color:`#2563eb`}),U(`done`),lt(W.trim()),Y(`已成功接入 ${W.trim()}`),window.setTimeout(()=>e(4),500)}catch(e){U(`error`),Y(e instanceof Error?e.message:`接入邮箱失败`)}finally{ot(!1)}}},nr=async e=>{let t=ut.trim();if(!t)Z(`error`),Q(`请粘贴 GitHub Personal Access Token，或直接跳过`);else{tn(!0),Q(`正在验证 GitHub Token…`);try{let n=await i(`/v1/github/auth`,{method:`PUT`,body:{token:t}});n?.authorized?(Z(`done`),an(n.user?.login||`已授权`),Q(`授权成功：@${n.user?.login||`GitHub`}`),window.setTimeout(()=>e(5),500)):(Z(`error`),Q(`Token 验证未通过，请确认权限后重试`))}catch(e){Z(`error`),Q(e instanceof Error?e.message:`GitHub 授权失败`)}finally{tn(!1)}}},rr=u.useCallback(()=>{if(h.current)return;h.current=!0,v(`loading`);let t=()=>e();if(typeof document>`u`||document.hidden||window.matchMedia?.(`(prefers-reduced-motion: reduce)`).matches){t();return}let n=new Promise(e=>{window.setTimeout(()=>{v(`ready`),e()},480)}),r=/AppleWebKit/i.test(navigator.userAgent)&&!/Chrome|Chromium|Edg/i.test(navigator.userAgent);l().then(({sweepPage:e})=>{e({at:{x:window.innerWidth/2,y:window.innerHeight/2},under:null,span:Math.min(window.innerWidth,window.innerHeight),from:`center`,colors:[`#009646`,`#35ba00`,`#8ceb5a`,`#c4ff78`],lean:!0,unname:!1,dpr:r?1:Math.min(1.5,window.devicePixelRatio||1),tune:{look:`wave`,from:`center`,gather:480,hold:1.25,strike:1.65,beat:120,snap:380,release:650,run:1180,letGo:200},work:n,change:()=>{d.flushSync(t)}})||n.then(t)}).catch(()=>{n.then(t)})},[e]),ir=e=>e===`done`?`rx-sc__status is-ok`:e===`error`?`rx-sc__status is-err`:e===`pending`?`rx-sc__status is-warn`:`rx-sc__status`;return I.jsxs(`div`,{className:`rx-setup-gate`,role:`dialog`,"aria-modal":`true`,"aria-label":`ReadX 启动环境检测与配置`,children:[I.jsx(le,{className:`rx-setup-gate__deck`,height:p,locale:`zh`,eyebrow:`ReadX · Pre-Launch Check`,index:t,active:r,paused:y,questions:z,cardTitles:tt,cardBadges:sn,onIndexChange:n,onActiveChange:f,renderCardContent:(e,t)=>{let{goTo:n}=t;if(e===0)return I.jsxs(`div`,{className:`rx-sc`,children:[I.jsxs(`span`,{className:ir(b),children:[I.jsx(c,{name:b===`done`?`checkCircle`:`compass`,size:13}),b===`checking`?`正在检测本地 OCR 配置…`:$(b)]}),I.jsx(`h3`,{className:`rx-sc__title`,children:`百度 PaddleOCR 配置`}),I.jsx(`p`,{className:`rx-sc__desc`,children:`前往 AI Studio 获取访问令牌后粘贴至此，检测通过即可进入下一张卡片。`}),I.jsxs(`a`,{className:`rx-sc__link`,href:R,target:`_blank`,rel:`noreferrer`,children:[I.jsx(c,{name:`externalLink`,size:13}),`打开获取令牌页面 (aistudio.baidu.com)`]}),I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsx(`label`,{htmlFor:`setup-ocr-token`,children:`PaddleOCR Access Token`}),I.jsxs(`div`,{className:`rx-sc__input-row`,children:[I.jsx(`input`,{id:`setup-ocr-token`,type:`password`,spellCheck:!1,autoComplete:`off`,className:`rx-sc__input`,value:ee,onChange:e=>S(e.target.value),placeholder:b===`done`?`已配置令牌，如需更换请粘贴新令牌`:`粘贴你的 Access Token`}),I.jsxs(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>void cn(S,E),children:[I.jsx(c,{name:`clipboard`,size:13}),`粘贴`]})]})]}),T?I.jsx(`div`,{className:`rx-sc__feedback${b===`done`?` is-ok`:b===`error`?` is-err`:``}`,children:T}):null,I.jsxs(`div`,{className:`rx-sc__btn-row`,children:[I.jsx(`button`,{type:`button`,className:`rx-sc__btn is-primary`,disabled:C,onClick:()=>void ln(n),children:C?`检测中…`:`保存并检测`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>n(1),children:`下一张 →`})]})]});if(e===1){let e=et.find(e=>e.id===k)??et[0],t=!e.local&&e.kind!==`codex`&&e.kind!==`claude`&&e.kind!==`kimi`&&e.kind!==`workbuddy`;return I.jsxs(`div`,{className:`rx-sc`,children:[I.jsxs(`span`,{className:ir(D),children:[I.jsx(c,{name:D===`done`?`checkCircle`:`sparkles`,size:13}),D===`checking`?`正在检测本地 Magpie 网关…`:te?.available?`Magpie 已自动连接`:$(D)]}),I.jsx(`h3`,{className:`rx-sc__title`,children:`AI 服务配置`}),te?.available?I.jsxs(`p`,{className:`rx-sc__desc`,children:[`已检测到本机 Magpie 网关（`,te.baseURL,`），默认已为你自动配好模型，也可在下方改选其它服务商。`]}):I.jsx(`p`,{className:`rx-sc__desc`,children:`未检测到运行中的 Magpie，请选择任意 ReadX 支持的服务商完成配置：`}),I.jsx(`div`,{className:`rx-sc__providers`,role:`listbox`,"aria-label":`AI 服务商`,children:et.map(e=>I.jsxs(`button`,{type:`button`,role:`option`,"aria-selected":k===e.id,className:`rx-sc__provider-chip${k===e.id?` is-selected`:``}`,onClick:()=>un(e),children:[I.jsx(s,{id:e.logo||e.id,size:15}),I.jsx(`span`,{children:e.name})]},e.id))}),I.jsxs(`div`,{className:`rx-sc__grid2`,children:[I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsx(`label`,{htmlFor:`setup-ai-url`,children:`API 地址`}),I.jsx(`input`,{id:`setup-ai-url`,spellCheck:!1,autoComplete:`off`,className:`rx-sc__input`,value:re,onChange:e=>j(e.target.value),placeholder:`https://api.example.com/v1`})]}),I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsx(`label`,{htmlFor:`setup-ai-model`,children:`模型名称`}),I.jsx(`input`,{id:`setup-ai-model`,spellCheck:!1,autoComplete:`off`,className:`rx-sc__input`,value:M,onChange:e=>ie(e.target.value),placeholder:e.model||`输入模型名`})]})]}),t?I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsxs(`label`,{htmlFor:`setup-ai-key`,children:[e.name,` API Key`]}),I.jsxs(`div`,{className:`rx-sc__input-row`,children:[I.jsx(`input`,{id:`setup-ai-key`,type:`password`,className:`rx-sc__input`,value:ae,onChange:e=>N(e.target.value),placeholder:`sk-...`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>void cn(N,F),children:`粘贴`})]})]}):null,se?I.jsx(`div`,{className:`rx-sc__feedback${D===`done`?` is-ok`:D===`error`?` is-err`:``}`,children:se}):null,I.jsxs(`div`,{className:`rx-sc__btn-row`,children:[I.jsx(`button`,{type:`button`,className:`rx-sc__btn is-primary`,disabled:P,onClick:()=>void dn(n),children:P?`保存测试中…`:`保存并测试`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>void on(),children:`重检 Magpie`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>n(2),children:`下一张 →`})]})]})}return e===2?I.jsxs(`div`,{className:`rx-sc`,children:[I.jsxs(`span`,{className:`rx-sc__status is-ok`,children:[I.jsx(c,{name:`checkCircle`,size:13}),`默认跟随全局`]}),I.jsx(`h3`,{className:`rx-sc__title`,children:`Bot 与灵枢配置`}),I.jsxs(`p`,{className:`rx-sc__desc`,children:[`ReadX Lab 中的「灵枢」个人助理与科研团队成员默认全部跟随全局 AI 配置：`,I.jsx(`strong`,{children:ce||`（将在第 2 张完成配置后自动生效）`})]}),I.jsxs(`div`,{className:`rx-sc__feedback is-ok`,children:[`提示：进入 ReadX 后，你随时可以打开左侧 `,I.jsx(`strong`,{children:`ReadX Lab → 成员详情 / 设置`}),`，为总管、文献侦察、代码工程、审稿人或灵枢单独指定不同模型与推理深度。`]}),I.jsxs(`div`,{className:`rx-sc__btn-row`,children:[I.jsx(`button`,{type:`button`,className:`rx-sc__btn is-primary`,onClick:()=>{V(`done`),n(3)},children:`好的，下一张 →`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn is-ghost`,onClick:()=>n(1),children:`← 返回 AI 配置`})]})]}):e===3?I.jsxs(`div`,{className:`rx-sc`,children:[I.jsxs(`span`,{className:ir(H),children:[I.jsx(c,{name:H===`done`?`checkCircle`:`mail`,size:13}),ct?`已接入 ${ct}`:$(H)]}),I.jsx(`h3`,{className:`rx-sc__title`,children:`接入个人邮箱（可选）`}),I.jsx(`p`,{className:`rx-sc__desc`,children:`自动识别 arXiv 推送、审稿邀请与截稿邮件，并由灵枢转为研究待办。也可先跳过。`}),I.jsxs(`div`,{className:`rx-sc__grid2`,children:[I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsx(`label`,{htmlFor:`setup-mail-email`,children:`邮箱地址`}),I.jsx(`input`,{id:`setup-mail-email`,className:`rx-sc__input`,value:W,onChange:e=>void er(e.target.value),placeholder:`you@example.com`})]}),I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsx(`label`,{htmlFor:`setup-mail-secret`,children:`授权码 / 密码`}),I.jsx(`input`,{id:`setup-mail-secret`,type:`password`,className:`rx-sc__input`,value:G,onChange:e=>rt(e.target.value),placeholder:`IMAP/SMTP 授权码`})]})]}),I.jsxs(`div`,{className:`rx-sc__grid2`,children:[I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsx(`label`,{htmlFor:`setup-mail-imap`,children:`IMAP 主机（留空自动识别）`}),I.jsx(`input`,{id:`setup-mail-imap`,className:`rx-sc__input`,value:it,onChange:e=>at(e.target.value),placeholder:`imap.example.com`})]}),I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsx(`label`,{htmlFor:`setup-mail-smtp`,children:`SMTP 主机（留空自动识别）`}),I.jsx(`input`,{id:`setup-mail-smtp`,className:`rx-sc__input`,value:K,onChange:e=>q(e.target.value),placeholder:`smtp.example.com`})]})]}),st?I.jsx(`div`,{className:`rx-sc__feedback${H===`done`?` is-ok`:H===`error`?` is-err`:``}`,children:st}):null,I.jsxs(`div`,{className:`rx-sc__btn-row`,children:[I.jsx(`button`,{type:`button`,className:`rx-sc__btn is-primary`,disabled:J,onClick:()=>void tr(n),children:J?`连接中…`:`测试并接入`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>{U(`skipped`),Y(`已跳过，后续可在「邮箱」页随时接入`),n(4)},children:`跳过此步 →`})]})]}):e===4?I.jsxs(`div`,{className:`rx-sc`,children:[I.jsxs(`span`,{className:ir(X),children:[I.jsx(c,{name:X===`done`?`checkCircle`:`lock`,size:13}),rn?`已授权 @${rn}`:$(X)]}),I.jsx(`h3`,{className:`rx-sc__title`,children:`授权个人 GitHub（可选）`}),I.jsx(`p`,{className:`rx-sc__desc`,children:`用于工作台 GitHub 瀑布流、收藏同步与更高 API 速率限制。也可以先跳过。`}),I.jsxs(`a`,{className:`rx-sc__link`,href:de,target:`_blank`,rel:`noreferrer`,children:[I.jsx(c,{name:`externalLink`,size:13}),`前往 GitHub 生成 Personal Access Token`]}),I.jsxs(`div`,{className:`rx-sc__field`,children:[I.jsx(`label`,{htmlFor:`setup-gh-token`,children:`GitHub Token`}),I.jsxs(`div`,{className:`rx-sc__input-row`,children:[I.jsx(`input`,{id:`setup-gh-token`,type:`password`,className:`rx-sc__input`,value:ut,onChange:e=>dt(e.target.value),placeholder:`ghp_... 或 github_pat_...`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>void cn(dt,Q),children:`粘贴`})]})]}),nn?I.jsx(`div`,{className:`rx-sc__feedback${X===`done`?` is-ok`:X===`error`?` is-err`:``}`,children:nn}):null,I.jsxs(`div`,{className:`rx-sc__btn-row`,children:[I.jsx(`button`,{type:`button`,className:`rx-sc__btn is-primary`,disabled:en,onClick:()=>void nr(n),children:en?`验证中…`:`验证并授权`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>{Z(`skipped`),Q(`已跳过，后续可在「工作台 → GitHub」随时授权`),n(8)},children:`跳过并完成 →`})]})]}):e===8?I.jsxs(`div`,{className:`rx-sc`,children:[I.jsxs(`span`,{className:`rx-sc__status is-ok`,children:[I.jsx(c,{name:`checkCircle`,size:13}),`环境就绪`]}),I.jsx(`h3`,{className:`rx-sc__title`,children:`欢迎进入 ReadX`}),I.jsxs(`p`,{className:`rx-sc__desc`,children:[`OCR（`,$(b),`）· AI（`,$(D),`）· Bot（跟随全局）· 邮箱（`,$(H),`）· GitHub（`,$(X),`）。`]}),I.jsx(`div`,{className:`rx-sc__btn-row`,children:I.jsxs(`button`,{type:`button`,className:`rx-sc__btn is-primary${_===`ready`?` is-ready`:``}`,disabled:y,onClick:rr,children:[_===`loading`?I.jsx(`span`,{className:`rx-setup-spinner`,"aria-hidden":`true`}):null,_===`ready`?I.jsx(c,{name:`check`,size:13}):null,_===`loading`?`正在进入…`:_===`ready`?`已就绪`:`进入 ReadX →`]})})]}):I.jsxs(`div`,{className:`rx-sc`,children:[I.jsx(`span`,{className:`rx-sc__status`,children:`ReadX 模块`}),I.jsx(`h3`,{className:`rx-sc__title`,children:tt[e]}),I.jsx(`p`,{className:`rx-sc__desc`,children:z[e]}),I.jsxs(`div`,{className:`rx-sc__btn-row`,children:[I.jsx(`button`,{type:`button`,className:`rx-sc__btn`,onClick:()=>n(0),children:`返回配置项`}),I.jsx(`button`,{type:`button`,className:`rx-sc__btn is-primary`,onClick:rr,children:`进入 ReadX →`})]})]})}}),I.jsxs(`div`,{className:`rx-setup-dock`,role:`navigation`,"aria-label":`配置步骤`,children:[[{idx:0,label:`OCR`,st:b},{idx:1,label:`AI`,st:D},{idx:2,label:`Bot`,st:B},{idx:3,label:`邮箱`,st:H},{idx:4,label:`GitHub`,st:X}].map(e=>I.jsxs(`button`,{type:`button`,className:`rx-setup-pill${r===e.idx?` is-active`:``}`,onClick:()=>{n(e.idx),f(e.idx)},children:[I.jsx(`span`,{className:`rx-setup-dot${e.st===`done`?` is-done`:e.st===`skipped`?` is-skip`:e.st===`pending`||e.st===`error`?` is-warn`:``}`}),I.jsx(`span`,{children:e.label})]},e.idx)),I.jsxs(`button`,{ref:g,type:`button`,className:`rx-setup-enter-btn${_===`ready`?` is-ready`:``}`,disabled:y,onClick:rr,children:[_===`loading`?I.jsx(`span`,{className:`rx-setup-spinner`,"aria-hidden":`true`}):null,_===`ready`?I.jsx(c,{name:`check`,size:13}):null,_===`loading`?`正在进入…`:_===`ready`?`已就绪`:`进入 ReadX`,_===`idle`?I.jsx(c,{name:`arrow`,size:13}):null]})]})]})}export{B as ReadXSetupGate};