import Head from '@docusaurus/Head';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';

import HomeStory from '@site/src/components/home/HomeStory';

export default function Home() {
  const { siteConfig } = useDocusaurusContext();

  return (
    <Layout title={siteConfig.title} description={siteConfig.tagline}>
      <Head>
        <html className="at-home-page" />
      </Head>
      <main>
        <HomeStory />
      </main>
    </Layout>
  );
}
