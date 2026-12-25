import { getImageProps, type StaticImageData } from "next/image";
import styles from "./landing.module.css";

type Props = { light: StaticImageData; dark: StaticImageData; alt: string; sizes: string; caption: string; wide?: boolean };

/** A real screen of the app, in the visitor's colour scheme. */
export function Screen({ light, dark, alt, sizes, caption, wide }: Props) {
  const night = getImageProps({ src: dark, alt, sizes }).props;
  const { alt: text, ...day } = getImageProps({ src: light, alt, sizes }).props;

  return (
    <figure className={wide ? styles.wideScreen : styles.phoneScreen}>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcSet={night.srcSet} sizes={sizes} />
        <img {...day} alt={text} />
      </picture>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}
